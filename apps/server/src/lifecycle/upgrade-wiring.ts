import { join } from "node:path";
import type { TsukaimaConfig } from "../config.ts";
import { ImageUpgradeService } from "../services/image-upgrade-service.ts";
import { listRegistryTags } from "../services/image-upgrade/registry-tags.ts";
import { UpdaterHandoff } from "../services/image-upgrade/updater-handoff.ts";
import type { UpgradePort } from "../services/upgrade-port.ts";
import { UpgradeService, type UpgradeServiceOptions } from "../services/upgrade-service.ts";
import { runtimeVersion } from "../version.ts";

/** Directory shared with the external updater; see `docs/operations/image-upgrades.md`. */
export const UPDATER_DIRECTORY = "updater";

/**
 * Picks the upgrade strategy for this deployment. `source` keeps the in-container git upgrade;
 * `image` is upstream-only and never touches the checkout. The git service is only built in
 * `source` mode, so an image deployment carries none of its git, workspace, or restart wiring.
 */
export function createUpgradePort(input: {
	readonly config: Pick<
		TsukaimaConfig,
		"dataDir" | "imageRepository" | "repositoryRoot" | "upgradeMode"
	>;
	readonly source: () => UpgradeServiceOptions;
	readonly image: Pick<
		ConstructorParameters<typeof ImageUpgradeService>[0],
		"audit" | "database" | "logger"
	>;
}): UpgradePort {
	const { config } = input;
	if (config.upgradeMode === "image") {
		return new ImageUpgradeService({
			...input.image,
			currentCommit: process.env.TSUKAIMA_COMMIT?.trim() ?? "",
			currentVersion: () => runtimeVersion(process.env, config.repositoryRoot),
			listTags: (repository) => listRegistryTags(repository),
			repository: config.imageRepository,
			updater: new UpdaterHandoff(join(config.dataDir, UPDATER_DIRECTORY)),
		});
	}
	return new UpgradeService(input.source());
}
