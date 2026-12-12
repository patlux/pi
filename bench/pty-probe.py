#!/usr/bin/env python3
"""Drive a Pi binary inside an 86x22 PTY and sample live physical memory.

Uses macOS proc_pid_rusage (RUSAGE_INFO_V4) for ri_phys_footprint and
ri_lifetime_max_phys_footprint, or Linux /proc/<pid>/status VmRSS / VmHWM.
Outputs a single JSON object to stdout.
"""

import ctypes
import fcntl
import json
import os
import pty
import re
import select
import struct
import subprocess
import sys
import termios
import time

ANSI_RE = re.compile(r"\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])")


if sys.platform == "darwin":
	_libsystem = ctypes.CDLL("/usr/lib/libSystem.B.dylib")

	class _RUsageInfoV4(ctypes.Structure):
		_fields_ = [
			("ri_uuid", ctypes.c_uint8 * 16),
			("ri_user_time", ctypes.c_uint64),
			("ri_system_time", ctypes.c_uint64),
			("ri_pkg_idle_wkups", ctypes.c_uint64),
			("ri_interrupt_wkups", ctypes.c_uint64),
			("ri_pageins", ctypes.c_uint64),
			("ri_wired_size", ctypes.c_uint64),
			("ri_resident_size", ctypes.c_uint64),
			("ri_phys_footprint", ctypes.c_uint64),
			("ri_proc_start_abstime", ctypes.c_uint64),
			("ri_proc_exit_abstime", ctypes.c_uint64),
			("ri_child_user_time", ctypes.c_uint64),
			("ri_child_system_time", ctypes.c_uint64),
			("ri_child_pkg_idle_wkups", ctypes.c_uint64),
			("ri_child_interrupt_wkups", ctypes.c_uint64),
			("ri_child_pageins", ctypes.c_uint64),
			("ri_child_elapsed_abstime", ctypes.c_uint64),
			("ri_diskio_bytesread", ctypes.c_uint64),
			("ri_diskio_byteswritten", ctypes.c_uint64),
			("ri_cpu_time_qos_default", ctypes.c_uint64),
			("ri_cpu_time_qos_maintenance", ctypes.c_uint64),
			("ri_cpu_time_qos_background", ctypes.c_uint64),
			("ri_cpu_time_qos_utility", ctypes.c_uint64),
			("ri_cpu_time_qos_legacy", ctypes.c_uint64),
			("ri_cpu_time_qos_user_initiated", ctypes.c_uint64),
			("ri_cpu_time_qos_user_interactive", ctypes.c_uint64),
			("ri_billed_system_time", ctypes.c_uint64),
			("ri_serviced_system_time", ctypes.c_uint64),
			("ri_logical_writes", ctypes.c_uint64),
			("ri_lifetime_max_phys_footprint", ctypes.c_uint64),
			("ri_instructions", ctypes.c_uint64),
			("ri_cycles", ctypes.c_uint64),
			("ri_billed_energy", ctypes.c_uint64),
			("ri_serviced_energy", ctypes.c_uint64),
			("ri_interval_max_phys_footprint", ctypes.c_uint64),
			("ri_runnable_time", ctypes.c_uint64),
		]


def sample_memory_mb(pid: int):
	if sys.platform == "darwin":
		info = _RUsageInfoV4()
		rc = _libsystem.proc_pid_rusage(pid, 4, ctypes.byref(info))
		if rc != 0:
			return None, None
		return info.ri_phys_footprint / 1048576.0, info.ri_lifetime_max_phys_footprint / 1048576.0
	if sys.platform.startswith("linux"):
		try:
			with open(f"/proc/{pid}/status", "r", encoding="utf-8") as fh:
				text = fh.read()
			rss = re.search(r"VmRSS:\s+(\d+)\s+kB", text)
			hwm = re.search(r"VmHWM:\s+(\d+)\s+kB", text)
			cur_mb = int(rss.group(1)) / 1024.0 if rss else None
			peak_mb = int(hwm.group(1)) / 1024.0 if hwm else cur_mb
			return cur_mb, peak_mb
		except OSError:
			return None, None
	return None, None


def strip_ansi(text: str) -> str:
	return ANSI_RE.sub("", text)


def run_probe(cfg: dict) -> dict:
	argv = cfg["argv"]
	cwd = cfg["cwd"]
	env = {**os.environ, **cfg.get("env", {})}
	cols = int(cfg.get("cols", 86))
	rows = int(cfg.get("rows", 22))
	ready_patterns = [re.compile(p) for p in cfg["readyPatterns"]]
	timeout_s = float(cfg.get("timeoutSec", 30.0))
	settle_s = float(cfg.get("settleSec", 0.45))

	master_fd, slave_fd = pty.openpty()
	fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

	t0 = time.perf_counter()
	proc = subprocess.Popen(
		argv,
		stdin=slave_fd,
		stdout=slave_fd,
		stderr=slave_fd,
		cwd=cwd,
		env=env,
		start_new_session=True,
		close_fds=True,
	)
	os.close(slave_fd)
	os.set_blocking(master_fd, False)

	raw_buf = bytearray()
	da1_answered = False
	ready_ms = None
	ready_at = None
	peak_mb = 0.0
	steady_mb = None
	exited_early = False

	def poll_mem():
		nonlocal peak_mb, steady_mb
		cur, pk = sample_memory_mb(proc.pid)
		if pk is not None and pk > peak_mb:
			peak_mb = pk
		if cur is not None:
			steady_mb = cur
			if cur > peak_mb:
				peak_mb = cur

	try:
		while True:
			now = time.perf_counter()
			elapsed = now - t0
			if ready_at is None and elapsed > timeout_s:
				break
			if ready_at is not None and (now - ready_at) >= settle_s:
				poll_mem()
				break

			rlist, _, _ = select.select([master_fd], [], [], 0.02)
			if rlist:
				while True:
					try:
						chunk = os.read(master_fd, 65536)
						if not chunk:
							break
						raw_buf.extend(chunk)
					except BlockingIOError:
						break
					except OSError:
						break
				if not da1_answered and b"\x1b[c" in raw_buf:
					da1_answered = True
					try:
						os.write(master_fd, b"\x1b[?62;22c")
					except OSError:
						pass

			poll_mem()

			if ready_at is None and raw_buf:
				plain = strip_ansi(raw_buf.decode("utf-8", errors="replace"))
				if any(pat.search(plain) for pat in ready_patterns):
					ready_at = time.perf_counter()
					ready_ms = (ready_at - t0) * 1000.0

			if proc.poll() is not None:
				exited_early = ready_at is None
				break
	finally:
		if proc.poll() is None:
			try:
				os.write(master_fd, b"\x03")
				time.sleep(0.05)
				os.write(master_fd, b"\x03")
			except OSError:
				pass
			try:
				proc.wait(timeout=1.0)
			except subprocess.TimeoutExpired:
				proc.terminate()
				try:
					proc.wait(timeout=1.0)
				except subprocess.TimeoutExpired:
					proc.kill()
					proc.wait(timeout=2.0)
		try:
			os.close(master_fd)
		except OSError:
			pass

	plain_tail = strip_ansi(raw_buf[-4096:].decode("utf-8", errors="replace"))
	return {
		"ok": ready_ms is not None and not exited_early,
		"readyMs": round(ready_ms, 1) if ready_ms is not None else None,
		"peakMb": round(peak_mb, 1) if peak_mb > 0 else None,
		"steadyMb": round(steady_mb, 1) if steady_mb is not None else None,
		"outputBytes": len(raw_buf),
		"tailPreview": plain_tail[-300:],
	}


if __name__ == "__main__":
	cfg = json.loads(sys.stdin.read())
	print(json.dumps(run_probe(cfg)))
