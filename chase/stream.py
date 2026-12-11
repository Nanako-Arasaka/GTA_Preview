"""RGB observations and the preview WebSocket contract."""

import asyncio
import base64
import json
import re
import time
from bisect import bisect_left
from collections import defaultdict, deque
from dataclasses import dataclass
from pathlib import Path

from websockets.asyncio.client import ClientConnection, connect

MAX_WIRE_BYTES = 8 * 1024 * 1024
MAX_JPEG_BYTES = 512 * 1024
MAX_JPEG_B64 = 4 * ((MAX_JPEG_BYTES + 2) // 3)


def wire_json(message):
    return json.dumps(message, separators=(",", ":"), ensure_ascii=True, allow_nan=False)


def socket(base, route):
    return connect(base.rstrip("/") + route, max_size=MAX_WIRE_BYTES, max_queue=4,
                   open_timeout=5, close_timeout=2, compression=None)


async def publish(ws: ClientConnection, frame: dict):
    async with asyncio.timeout(3):
        await ws.send(wire_json({"type": "chase_frame", "version": 1, "frame": frame}))
        reply = json.loads(await ws.recv())
    if reply.get("type") == "ack" and isinstance(reply.get("chase_seq"), int):
        return True
    # The preview can change source while an inference is finishing.
    if frame["source"] == "model" and reply.get("message") in {
        "chase sensor epoch mismatch", "chase capture timestamp did not advance",
    }:
        return False
    raise ValueError(f"preview rejected chase frame: {reply}")


def image_fields(provider, source, width, height, jpeg_b64):
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", provider):
        raise ValueError("provider must contain 1–64 ASCII letters, digits, dots, dashes or underscores")
    if type(width) is not int or type(height) is not int or not (1 <= width <= 1280 and 1 <= height <= 720):
        raise ValueError("chase image must be 1–1280 × 1–720 pixels")
    if not isinstance(jpeg_b64, str) or not 4 <= len(jpeg_b64) <= MAX_JPEG_B64:
        raise ValueError("invalid chase JPEG payload size")
    return {"source": source, "provider": provider, "width": width, "height": height, "jpeg_b64": jpeg_b64}


@dataclass(frozen=True)
class RgbSample:
    timestamp_ms: int
    arrival: float
    base_pose: dict
    rgb8_b64: str

    def wire(self):
        return {
            "timestamp_ms": self.timestamp_ms,
            "base_pose": self.base_pose,
            "rgb8_b64": self.rgb8_b64,
        }


@dataclass(frozen=True)
class Window:
    epoch: int
    anchor: RgbSample
    cameras: list[dict]
    missing_camera_ids: list[str]


class Observations:
    """Keep a bounded per-camera history and select only causal, recent inputs."""

    def __init__(self, camera_ids=(), history=4):
        self.camera_ids = tuple(dict.fromkeys(camera_ids))
        self.history = history
        self.epoch = None
        self.scene_source = None
        self.slots: dict[str, dict] = {}
        self.frames: dict[str, deque[RgbSample]] = {}

    def accept(self, message, arrival=None):
        if message.get("version") != 1:
            return None
        if message.get("type") == "snapshot":
            config = message.get("sensors") or {}
            epoch = config.get("epoch")
            if epoch != self.epoch:
                self.epoch = epoch
                self.frames.clear()
                self.slots = {
                    slot["sensor_id"]: slot for slot in config.get("slots", [])
                    if slot["model"]["type"] in {"rgb", "rgbd"}
                    and (not self.camera_ids or slot["sensor_id"] in self.camera_ids)
                }
            self.scene_source = message["source"]
            return None
        if message.get("type") != "sensor_frame" or self.epoch is None or message.get("epoch") != self.epoch:
            return None

        frame = message["frame"]
        camera_id = frame["sensor_id"]
        slot = self.slots.get(camera_id)
        rgb = frame["data"].get("rgb8_b64")
        timestamp_ms = frame["timestamp_ms"]
        if slot is None or not rgb or timestamp_ms <= 0:
            return None
        samples = self.frames.setdefault(camera_id, deque(maxlen=self.history))
        if samples and samples[-1].timestamp_ms >= timestamp_ms:
            return None
        sample = RgbSample(timestamp_ms, time.monotonic() if arrival is None else arrival, frame["base_pose"], rgb)
        samples.append(sample)
        return camera_id, slot, sample

    def window(self, *, now, skew_ms, history_ms, fresh_ms):
        newest = {key: history[-1] for key, history in self.frames.items()
                  if history and (now - history[-1].arrival) * 1000 <= fresh_ms}
        if not newest or self.epoch is None:
            return None
        anchor = max(newest.values(), key=lambda sample: sample.timestamp_ms)
        cameras = []
        missing = []
        for camera_id in self.camera_ids or self.slots:
            recent = newest.get(camera_id)
            if recent is None or anchor.timestamp_ms - recent.timestamp_ms > min(skew_ms, history_ms):
                missing.append(camera_id)
                continue
            slot = self.slots[camera_id]
            frames = [
                {**sample.wire(), "age_ms": anchor.timestamp_ms - sample.timestamp_ms}
                for sample in self.frames[camera_id]
                if 0 <= anchor.timestamp_ms - sample.timestamp_ms <= history_ms
            ]
            cameras.append({
                "sensor_id": camera_id,
                "intrinsics": slot["model"]["intrinsics"],
                "extrinsics": slot["extrinsics"],
                "frames": frames,
            })
        return Window(self.epoch, anchor, cameras, missing)


async def record(base, output: Path, seconds, camera_ids):
    observations = Observations(camera_ids, history=1)
    counts = {}
    output.parent.mkdir(parents=True, exist_ok=True)
    async with socket(base, "/stream") as ws:
        with output.open("x", encoding="utf-8") as file:
            try:
                file.write(wire_json({"type": "capture", "version": 1}) + "\n")
                try:
                    async with asyncio.timeout(seconds):
                        async for line in ws:
                            accepted = observations.accept(json.loads(line))
                            if accepted is None:
                                continue
                            camera_id, slot, sample = accepted
                            file.write(wire_json({
                                "sensor_id": camera_id, "epoch": observations.epoch,
                                "scene_source": observations.scene_source,
                                "intrinsics": slot["model"]["intrinsics"], "extrinsics": slot["extrinsics"],
                                **sample.wire(),
                            }) + "\n")
                            counts[camera_id] = counts.get(camera_id, 0) + 1
                except TimeoutError:
                    pass
                if not counts:
                    raise ValueError("no RGB frames arrived during the recording")
            except BaseException:
                file.close()
                output.unlink()
                raise
    print(wire_json({"capture": str(output), "frames": counts}))


def captured_samples(capture: Path):
    with capture.open(encoding="utf-8") as source:
        if json.loads(source.readline()) != {"type": "capture", "version": 1}:
            raise ValueError("unsupported capture format")
        for line in source:
            yield json.loads(line)


def clip_frames(capture: Path, camera_id, skip, count):
    selected = []
    seen = 0
    for sample in captured_samples(capture):
        if sample["sensor_id"] != camera_id:
            continue
        seen += 1
        if seen <= skip:
            continue
        if selected and (sample["epoch"] != selected[0]["epoch"]
                         or sample["intrinsics"] != selected[0]["intrinsics"]
                         or sample["timestamp_ms"] <= selected[-1]["timestamp_ms"]):
            raise ValueError("clip crossed a camera reset or nonmonotonic timestamp; choose another start frame")
        selected.append(sample)
        if len(selected) == count:
            return selected
    raise ValueError(f"{camera_id}: need {count} RGB frames after frame {skip}, found {len(selected)}")


def rgb_bytes(sample):
    image = base64.b64decode(sample["rgb8_b64"], validate=True)
    intrinsics = sample["intrinsics"]
    if len(image) != intrinsics["width"] * intrinsics["height"] * 3:
        raise ValueError("RGB byte count does not match intrinsics")
    return image


def p95(values):
    ordered = sorted(values)
    return ordered[(95 * len(ordered) + 99) // 100 - 1] if ordered else None


def inspect_capture(capture: Path, reference, tolerance_ms):
    epochs = defaultdict(lambda: defaultdict(list))
    for sample in captured_samples(capture):
        epochs[sample["epoch"]][sample["sensor_id"]].append(sample["timestamp_ms"])
    if not epochs:
        raise ValueError("capture contains no RGB samples")
    if reference and not any(reference in cameras for cameras in epochs.values()):
        raise ValueError(f"reference camera was not recorded: {reference}")

    result = {}
    for epoch, cameras in epochs.items():
        reference_times = sorted(cameras.get(reference, []))
        summaries = {}
        for name, times in cameras.items():
            gaps = [later - earlier for earlier, later in zip(times, times[1:])]
            duration = times[-1] - times[0]
            summary = {
                "frames": len(times),
                "mean_fps": round((len(times) - 1) * 1000 / duration, 2) if duration > 0 else None,
                "p95_gap_ms": p95(gaps),
                "max_gap_ms": max(gaps, default=None),
                "out_of_order_or_duplicate": sum(gap <= 0 for gap in gaps),
            }
            if reference and name != reference:
                matched = []
                for timestamp in times:
                    right = bisect_left(reference_times, timestamp)
                    candidates = reference_times[max(0, right - 1):right + 1]
                    if candidates:
                        delta = min(abs(timestamp - other) for other in candidates)
                        if delta <= tolerance_ms:
                            matched.append(delta)
                summary.update(reference_matches=len(matched), reference_p95_delta_ms=p95(matched))
            summaries[name] = summary
        result[str(epoch)] = summaries
    return {"reference_camera": reference, "tolerance_ms": tolerance_ms, "epochs": result}
