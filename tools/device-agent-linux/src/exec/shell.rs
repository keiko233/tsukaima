//! Async shell command executor with timeout enforcement and 32,000-char clipping
//! matching `DEVICE_EXEC_OUTPUT_MAX_CHARS`.

use crate::protocol::control::{ExecRequest, ExecResult, DEVICE_EXEC_OUTPUT_MAX_CHARS};
use anyhow::{anyhow, Result};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

#[derive(Debug, Clone)]
pub struct ShellExecutor {
    pub allowed: bool,
}

impl ShellExecutor {
    pub fn new(allowed: bool) -> Self {
        Self { allowed }
    }

    pub async fn execute(&self, request: &ExecRequest) -> Result<ExecResult> {
        if !self.allowed {
            return Err(anyhow!(
                "shell execution is disabled on this agent (pass --allow-shell-exec to enable)"
            ));
        }

        let started = Instant::now();
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(&request.command);

        if let Some(ref cwd) = request.cwd {
            cmd.current_dir(cwd);
        }
        if let Some(ref env_map) = request.env {
            for (k, v) in env_map {
                cmd.env(k, v);
            }
        }

        if request.background {
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let child = cmd.spawn()?;
            let pid = child.id().unwrap_or(0);
            return Ok(ExecResult {
                ok: true,
                target_id: request.target_id.clone(),
                exit_code: 0,
                stdout: format!("spawned background process pid={pid}"),
                stderr: String::new(),
                duration_ms: started.elapsed().as_millis() as u64,
                timed_out: None,
                truncated: None,
            });
        }

        cmd.stdin(if request.stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

        let mut child = cmd.spawn()?;
        if let Some(ref input) = request.stdin {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(input.as_bytes()).await;
                let _ = stdin.shutdown().await;
            }
        }

        let timeout = Duration::from_millis(request.timeout_ms.clamp(200, 120_000));
        match tokio::time::timeout(timeout, child.wait_with_output()).await {
            Ok(Ok(output)) => {
                let raw_stdout = String::from_utf8_lossy(&output.stdout);
                let raw_stderr = String::from_utf8_lossy(&output.stderr);
                let (stdout, out_trunc) = clip_chars(&raw_stdout, DEVICE_EXEC_OUTPUT_MAX_CHARS);
                let (stderr, err_trunc) = clip_chars(&raw_stderr, DEVICE_EXEC_OUTPUT_MAX_CHARS);
                let exit_code = output.status.code().unwrap_or(-1);
                let truncated = if out_trunc || err_trunc {
                    Some(true)
                } else {
                    None
                };
                Ok(ExecResult {
                    ok: exit_code == 0,
                    target_id: request.target_id.clone(),
                    exit_code,
                    stdout,
                    stderr,
                    duration_ms: started.elapsed().as_millis() as u64,
                    timed_out: None,
                    truncated,
                })
            }
            Ok(Err(err)) => Err(err.into()),
            Err(_) => Ok(ExecResult {
                ok: false,
                target_id: request.target_id.clone(),
                exit_code: 124,
                stdout: String::new(),
                stderr: format!("command timed out after {}ms", request.timeout_ms),
                duration_ms: started.elapsed().as_millis() as u64,
                timed_out: Some(true),
                truncated: None,
            }),
        }
    }
}

pub fn clip_chars(s: &str, max_chars: usize) -> (String, bool) {
    let mut chars = s.chars();
    let clipped: String = chars.by_ref().take(max_chars).collect();
    let was_truncated = chars.next().is_some();
    (clipped, was_truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn executes_shell_and_clips_32k_output() {
        let exec = ShellExecutor::new(true);
        let res = exec
            .execute(&ExecRequest {
                target_id: "linux:0".into(),
                command: "printf 'hello world'".into(),
                cwd: None,
                env: None,
                stdin: None,
                background: false,
                timeout_ms: 5_000,
            })
            .await
            .unwrap();
        assert!(res.ok);
        assert_eq!(res.exit_code, 0);
        assert_eq!(res.stdout, "hello world");
        assert_eq!(res.truncated, None);

        let big = "a".repeat(40_000);
        let (clipped, trunc) = clip_chars(&big, DEVICE_EXEC_OUTPUT_MAX_CHARS);
        assert!(trunc);
        assert_eq!(clipped.chars().count(), DEVICE_EXEC_OUTPUT_MAX_CHARS);
    }

    #[tokio::test]
    async fn rejects_when_disabled() {
        let exec = ShellExecutor::new(false);
        let err = exec
            .execute(&ExecRequest {
                target_id: "linux:0".into(),
                command: "echo nope".into(),
                cwd: None,
                env: None,
                stdin: None,
                background: false,
                timeout_ms: 1_000,
            })
            .await
            .unwrap_err();
        assert!(err.to_string().contains("disabled"));
    }
}
