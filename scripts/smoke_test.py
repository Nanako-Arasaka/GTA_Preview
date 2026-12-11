#!/usr/bin/env python3
"""Integration test against an already running backend (uses examples requirements)."""
import asyncio
import base64
import json
import time
from pathlib import Path

from websockets.asyncio.client import connect

BASE = "ws://127.0.0.1:9001"


async def until(ws, predicate):
    async with asyncio.timeout(5):
        while True:
            message = json.loads(await ws.recv())
            if predicate(message):
                return message


async def main():
    async with connect(BASE + "/stream", max_size=8 * 1024 * 1024, close_timeout=1) as a, connect(BASE + "/stream", max_size=8 * 1024 * 1024, close_timeout=1) as b, connect(BASE + "/ingest", close_timeout=1) as producer:
        # Explicitly enable mock so this check is repeatable after external sessions.
        await a.send(json.dumps({"type": "control", "version": 1, "mock_enabled": True}))
        mock = await until(a, lambda m: m.get("type") == "snapshot" and m["source"] == "mock" and bool(m["state"]["point_cloud"]["points"]))
        assert mock["version"] == 1 and mock["state"]["markers"]
        assert len(mock["state"]["joints"]) == 12
        moving = await until(a, lambda m: m.get("type") == "snapshot" and m["seq"] > mock["seq"])
        assert moving["state"]["joints"] != mock["state"]["joints"]
        config = moving["sensors"]
        slots = {item["sensor_id"]: item["model"] for item in config["slots"]}
        assert set(slots) == {"cam_front_rgbd", "lidar_front_l1", "cam_left", "cam_right", "cam_rear"}
        frames = {}
        async with asyncio.timeout(5):
            while frames.keys() != slots.keys():
                packet = await until(a, lambda m: m.get("type") == "sensor_frame" and m["epoch"] == config["epoch"])
                frame = packet["frame"]
                assert frame["sensor_id"] in slots
                frames[frame["sensor_id"]] = frame
        for name, frame in frames.items():
            data, model = frame["data"], slots[name]
            assert data["kind"] == model["type"] and frame["timestamp_ms"] > 0
            if data["kind"] == "lidar":
                assert data["points"]
            else:
                i = model["intrinsics"]
                count = i["width"] * i["height"]
                assert len(base64.b64decode(data["rgb8_b64"], validate=True)) == count * 3
                if data["kind"] == "rgbd":
                    depth = base64.b64decode(data["depth_u16le_b64"], validate=True)
                    assert len(depth) == count * 2 and any(depth)
        await a.send(json.dumps({"type": "heartbeat", "client_time_ms": 123}))
        heartbeat = await until(a, lambda m: m.get("type") == "heartbeat")
        assert heartbeat["client_time_ms"] == 123
        update = json.loads((Path(__file__).parent.parent / "protocol/examples/update.json").read_text())
        update["timestamp_ms"] = time.time_ns() // 1_000_000
        await producer.send(json.dumps(update))
        ack = json.loads(await producer.recv())
        assert ack["type"] == "ack", ack
        for ws in (a, b):
            snapshot = await until(ws, lambda m: m.get("type") == "snapshot" and m["seq"] >= ack["seq"] and m["source"] == "external")
            assert snapshot["state"]["pose"] == update["pose"]
            assert snapshot["state"]["joints"] == update["joints"]
            assert snapshot["sensors"]["epoch"] != config["epoch"]
            assert not snapshot["mock_enabled"]
        sensor_patch = {
            "type": "update", "version": 1, "timestamp_ms": update["timestamp_ms"],
            "sensor_frames": {"config_revision": config["revision"], "frames": [{
                "sensor_id": "lidar_front_l1", "timestamp_ms": update["timestamp_ms"],
                "base_pose": {"position": [8, 0, 0.32], "orientation": [0, 0, 0, 1]},
                "data": {"kind": "lidar", "points": [[1, 0, 0], [2, 1, 0]]},
            }]},
        }
        await producer.send(json.dumps(sensor_patch))
        sensor_ack = json.loads(await producer.recv())
        assert sensor_ack["type"] == "ack", sensor_ack
        packet = await until(a, lambda m: m.get("type") == "sensor_frame" and m["seq"] == sensor_ack["seq"])
        assert packet["frame"] == sensor_patch["sensor_frames"]["frames"][0]
        sensor_patch["sensor_frames"]["config_revision"] += 1
        await producer.send(json.dumps(sensor_patch))
        assert json.loads(await producer.recv())["type"] == "error"
        # Invalid updates must not replace valid cached state.
        await producer.send('{"type":"update","version":99,"timestamp_ms":0}')
        assert json.loads(await producer.recv())["type"] == "error"
        await producer.send(b"reserved")
        assert json.loads(await producer.recv())["type"] == "error"
        await producer.send(json.dumps({**update, "joints": [0, 0.8, -1.6]}))
        assert json.loads(await producer.recv())["type"] == "error"
        # A partial update preserves point cloud; an empty path explicitly clears it.
        await producer.send(json.dumps({"type": "update", "version": 1, "timestamp_ms": update["timestamp_ms"], "path": []}))
        ack = json.loads(await producer.recv())
        async with connect(BASE + "/stream", max_size=8 * 1024 * 1024, close_timeout=1) as fresh:
            snapshot = await until(fresh, lambda m: m.get("type") == "snapshot" and m["seq"] >= ack["seq"])
            assert snapshot["state"]["path"] == []
            assert snapshot["state"]["point_cloud"] == update["point_cloud"]
            assert snapshot["state"]["joints"] == update["joints"]
        # A pose-only frame restores the standing pose without clearing layers.
        await producer.send(json.dumps({key: update[key] for key in ("type", "version", "timestamp_ms", "pose")}))
        ack = json.loads(await producer.recv())
        standing = await until(a, lambda m: m.get("type") == "snapshot" and m["seq"] >= ack["seq"])
        assert "joints" not in standing["state"]
        assert standing["state"]["point_cloud"] == update["point_cloud"]
        assert standing["sensors"]["epoch"] == packet["epoch"]
        # Publisher stays near 30 Hz even while the algorithm pushes at 200 Hz.
        async def burst():
            for i in range(100):
                await producer.send(json.dumps({"type": "update", "version": 1, "timestamp_ms": i}))
                assert json.loads(await producer.recv())["type"] == "ack"
                await asyncio.sleep(0.005)
        task = asyncio.create_task(burst())
        count = 0
        # Consume only frames sent after this measurement begins (old queued frames excluded).
        start_ms = time.time_ns() // 1_000_000
        async with asyncio.timeout(3):
            while not task.done():
                frame = json.loads(await a.recv())
                if frame.get("type") == "snapshot" and frame["sent_at_ms"] >= start_ms:
                    count += 1
        await task
        assert 3 <= count <= 40, count
        await a.send(json.dumps({"type": "control", "version": 1, "mock_enabled": True}))
        await until(a, lambda m: m.get("type") == "snapshot" and m["source"] == "mock")
    print("PASS: mock trot and five sensor feeds, external frames and config revision validation, heartbeat, joints, two clients, cache, throttling, mock resume")


if __name__ == "__main__":
    asyncio.run(main())
