import ctypes
import select
import sys
import time

import dbus


POINTER = 1
ABSOLUTE = 2
SCROLL = 16
BUTTON = 32
DEVICE_ADDED = 5
DEVICE_REMOVED = 6
DEVICE_RESUMED = 8
LEFT_BUTTON = 0x110


def function(library, name, argument_types, result_type=None):
	fn = getattr(library, name)
	fn.argtypes = argument_types
	fn.restype = result_type
	return fn


class EisBridge:
	def __init__(self):
		self.lib = ctypes.CDLL("libei.so.1")
		pointer = ctypes.c_void_p
		self.new_sender = function(self.lib, "ei_new_sender", [pointer], pointer)
		self.setup_fd = function(self.lib, "ei_setup_backend_fd", [pointer, ctypes.c_int], ctypes.c_int)
		self.get_fd = function(self.lib, "ei_get_fd", [pointer], ctypes.c_int)
		self.dispatch = function(self.lib, "ei_dispatch", [pointer])
		self.get_event = function(self.lib, "ei_get_event", [pointer], pointer)
		self.event_type = function(self.lib, "ei_event_get_type", [pointer], ctypes.c_int)
		self.event_seat = function(self.lib, "ei_event_get_seat", [pointer], pointer)
		self.event_device = function(self.lib, "ei_event_get_device", [pointer], pointer)
		self.event_unref = function(self.lib, "ei_event_unref", [pointer], pointer)
		self.bind = function(self.lib, "ei_seat_bind_capabilities", [pointer, ctypes.c_int, pointer])
		self.has_capability = function(
			self.lib, "ei_device_has_capability", [pointer, ctypes.c_int], ctypes.c_bool
		)
		self.start = function(self.lib, "ei_device_start_emulating", [pointer, ctypes.c_uint32])
		self.move_absolute = function(
			self.lib, "ei_device_pointer_motion_absolute", [pointer, ctypes.c_double, ctypes.c_double]
		)
		self.button = function(
			self.lib, "ei_device_button_button", [pointer, ctypes.c_uint32, ctypes.c_bool]
		)
		self.scroll = function(
			self.lib, "ei_device_scroll_discrete", [pointer, ctypes.c_int32, ctypes.c_int32]
		)
		self.frame = function(self.lib, "ei_device_frame", [pointer, ctypes.c_uint64])
		self.now = function(self.lib, "ei_now", [pointer], ctypes.c_uint64)
		self.unref = function(self.lib, "ei_unref", [pointer], pointer)
		self.context = None
		self.absolute = None
		self.devices = []
		self.ready = False
		self.sequence = 0
		self.pressed_buttons = set()

	def connect(self):
		bus = dbus.SessionBus()
		remote = bus.get_object("org.kde.KWin", "/org/kde/KWin/EIS/RemoteDesktop")
		fd = remote.connectToEIS(7, dbus_interface="org.kde.KWin.EIS.RemoteDesktop")[0].take()
		self.context = self.new_sender(None)
		if not self.context or self.setup_fd(self.context, fd) != 0:
			raise RuntimeError("could not open KDE EIS input channel")
		deadline = time.monotonic() + 2.0
		while time.monotonic() < deadline:
			self.poll(0.1)
			if self.ready:
				return
		raise RuntimeError("KDE EIS absolute pointer did not become ready")

	def bind_seat(self, seat):
		for capability in (POINTER, ABSOLUTE, SCROLL, BUTTON):
			self.bind(seat, capability, None)

	def poll(self, timeout):
		if not select.select([self.get_fd(self.context)], [], [], timeout)[0]:
			return
		self.dispatch(self.context)
		while True:
			event = self.get_event(self.context)
			if not event:
				break
			kind = self.event_type(event)
			if kind == 3:
				self.bind_seat(self.event_seat(event))
			elif kind == DEVICE_ADDED:
				device = self.event_device(event)
				self.devices.append(device)
				if self.has_capability(device, ABSOLUTE):
					self.absolute = device
			elif kind == DEVICE_REMOVED:
				device = self.event_device(event)
				self.devices = [candidate for candidate in self.devices if candidate != device]
				if device == self.absolute:
					self.absolute = None
					self.ready = False
			elif kind == DEVICE_RESUMED:
				device = self.event_device(event)
				self.sequence += 1
				self.start(device, self.sequence)
				if device == self.absolute:
					self.ready = True
			elif kind == 2:
				raise RuntimeError("KDE EIS input channel disconnected")
			self.event_unref(event)

	def emit(self, device, timestamp=None):
		if timestamp is None:
			timestamp = self.now(self.context)
		self.frame(device, timestamp)
		self.dispatch(self.context)
		self.poll(0)

	def execute(self, command, arguments):
		self.poll(0)
		if command == "move":
			self.move_absolute(self.absolute, float(arguments[0]), float(arguments[1]))
			self.emit(self.absolute)
		elif command == "down":
			self.move_absolute(self.absolute, float(arguments[0]), float(arguments[1]))
			self.emit(self.absolute)
			self.press_button(self.absolute, LEFT_BUTTON, True)
			self.emit(self.absolute)
		elif command == "up":
			self.move_absolute(self.absolute, float(arguments[0]), float(arguments[1]))
			self.emit(self.absolute)
			self.press_button(self.absolute, LEFT_BUTTON, False)
			self.emit(self.absolute)
		elif command == "click":
			self.move_absolute(self.absolute, float(arguments[0]), float(arguments[1]))
			self.press_button(self.absolute, LEFT_BUTTON, True)
			self.emit(self.absolute)
			self.press_button(self.absolute, LEFT_BUTTON, False)
			self.emit(self.absolute)
		elif command == "drag":
			start_x, start_y, end_x, end_y, duration = arguments
			duration_seconds = float(duration)
			self.move_absolute(self.absolute, float(start_x), float(start_y))
			self.emit(self.absolute)
			self.press_button(self.absolute, LEFT_BUTTON, True)
			self.emit(self.absolute)
			try:
				if duration_seconds > 0:
					time.sleep(0.03)
				for index in range(1, 13):
					ratio = index / 12.0
					self.move_absolute(
						self.absolute,
						float(start_x) + (float(end_x) - float(start_x)) * ratio,
						float(start_y) + (float(end_y) - float(start_y)) * ratio,
					)
					self.emit(self.absolute)
					if duration_seconds > 0:
						time.sleep(duration_seconds / 12000)
				if duration_seconds > 0:
					time.sleep(0.04)
			finally:
				self.press_button(self.absolute, LEFT_BUTTON, False)
				self.emit(self.absolute)
		elif command == "scroll":
			self.move_absolute(self.absolute, float(arguments[0]), float(arguments[1]))
			self.scroll(self.absolute, 0, int(arguments[2]))
			self.emit(self.absolute)
		else:
			raise ValueError("unsupported input command")

	def press_button(self, device, button, pressed):
		if pressed:
			self.pressed_buttons.add(button)
		else:
			self.pressed_buttons.discard(button)
		self.button(device, button, pressed)

	def release(self):
		if not self.context:
			return
		if self.absolute and self.pressed_buttons:
			for button in self.pressed_buttons:
				self.button(self.absolute, button, False)
			self.pressed_buttons.clear()
			self.emit(self.absolute)
		self.dispatch(self.context)


def main():
	bridge = EisBridge()
	try:
		bridge.connect()
		print("READY", flush=True)
		for line in sys.stdin:
			try:
				parts = line.rstrip("\n").split(" ")
				if parts[0] == "release":
					bridge.release()
				else:
					bridge.execute(parts[0], parts[1:])
				print("OK", flush=True)
			except Exception as error:
				print(f"ERROR {error}", flush=True)
				return 1
	finally:
		if bridge.context:
			try:
				bridge.release()
			finally:
				bridge.unref(bridge.context)
	return 0


if __name__ == "__main__":
	sys.exit(main())
