"""Unit tests for stale, missing and out-of-order RGB input."""

import tempfile
import unittest
from pathlib import Path

from chase.stream import Observations, inspect_capture, wire_json

POSE = {"position": [0, 0, 0], "orientation": [0, 0, 0, 1]}


def snapshot(epoch):
    slots = [{"sensor_id": name, "model": {"type": "rgb", "intrinsics": {"width": 1, "height": 1}},
              "extrinsics": POSE} for name in ("front", "left", "rear")]
    return {"type": "snapshot", "version": 1, "source": "external",
            "sensors": {"epoch": epoch, "slots": slots}}


def rgb(camera, timestamp, epoch=1, payload="AAAA"):
    return {"type": "sensor_frame", "version": 1, "epoch": epoch, "frame": {
        "sensor_id": camera, "timestamp_ms": timestamp, "base_pose": POSE,
        "data": {"kind": "rgb", "rgb8_b64": payload},
    }}


class ObservationsTest(unittest.TestCase):
    def test_latest_available_camera_anchors_and_missing_cameras_do_not_block(self):
        source = Observations(history=2)
        source.accept(snapshot(1))
        source.accept(rgb("front", 850), arrival=0.0)
        source.accept(rgb("left", 1000), arrival=0.1)
        source.accept(rgb("left", 1080), arrival=0.2)
        source.accept(rgb("left", 1100), arrival=0.3)
        source.accept(rgb("rear", 1100, payload=None), arrival=0.3)
        window = source.window(now=0.4, skew_ms=100, history_ms=400, fresh_ms=500)
        self.assertEqual(window.anchor.timestamp_ms, 1100)
        self.assertEqual(window.missing_camera_ids, ["front", "rear"])
        self.assertEqual([f["age_ms"] for f in window.cameras[0]["frames"]], [20, 0])

    def test_duplicate_stale_and_pre_reset_frames_are_excluded(self):
        source = Observations(camera_ids=["front"])
        source.accept(snapshot(1))
        source.accept(rgb("front", 1050), arrival=0.0)
        self.assertIsNone(source.accept(rgb("front", 1050), arrival=0.1))
        self.assertIsNone(source.accept(rgb("front", 1030), arrival=0.2))
        self.assertIsNone(source.window(now=1.0, skew_ms=100, history_ms=400, fresh_ms=500))
        source.accept(snapshot(2))
        self.assertIsNone(source.accept(rgb("front", 1200), arrival=1.0))
        self.assertIsNone(source.window(now=1.0, skew_ms=100, history_ms=400, fresh_ms=500))
        self.assertIsNotNone(source.accept(rgb("front", 10, epoch=2), arrival=1.1))

    def test_reference_alignment_never_crosses_sensor_epochs(self):
        capture = [{"type": "capture", "version": 1}]
        for name, time, epoch in [
            ("front", 100, 1), ("reference", 120, 1), ("front", 180, 1),
            ("front", 121, 2), ("reference", 170, 2),
        ]:
            capture.append({"sensor_id": name, "timestamp_ms": time, "epoch": epoch})
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "capture.jsonl"
            path.write_text("\n".join(map(wire_json, capture)), encoding="utf-8")
            report = inspect_capture(path, "reference", 25)
        self.assertEqual(report["epochs"]["1"]["front"]["p95_gap_ms"], 80)
        self.assertEqual(report["epochs"]["1"]["front"]["reference_matches"], 1)
        self.assertEqual(report["epochs"]["1"]["front"]["reference_p95_delta_ms"], 20)
        self.assertEqual(report["epochs"]["2"]["front"]["reference_matches"], 0)


if __name__ == "__main__":
    unittest.main()
