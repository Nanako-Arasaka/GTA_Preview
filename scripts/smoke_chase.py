"""End-to-end check against an isolated server and a test-only model process."""

import asyncio
import json
import os
import socket as tcp
import subprocess
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

from chase.live import run_live
from chase.media import prepare_recam, replay, run_recam
from chase.stream import record, socket, wire_json

ROOT = Path(__file__).resolve().parents[1]


async def until(ws, predicate):
    async with asyncio.timeout(5):
        async for line in ws:
            message = json.loads(line)
            if predicate(message):
                return message
    raise AssertionError("stream ended early")


def frame_from(source):
    return lambda event: event.get("type") == "chase_frame" and event["frame"]["source"] == source


def make_test_runtime(temp: Path):
    checkout = temp / "test-runtime"
    files = [
        "models/ReCamMaster/checkpoints/step20000.ckpt",
        "models/Wan-AI/Wan2.1-T2V-1.3B/diffusion_pytorch_model.safetensors",
        "models/Wan-AI/Wan2.1-T2V-1.3B/models_t5_umt5-xxl-enc-bf16.pth",
        "models/Wan-AI/Wan2.1-T2V-1.3B/Wan2.1_VAE.pth",
        "example_test_data/cameras/camera_extrinsics.json",
    ]
    for name in files:
        path = checkout / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    (checkout / "inference_recammaster.py").write_text("""
import argparse
import shutil
from pathlib import Path

parser = argparse.ArgumentParser()
for option in ("dataset_path", "ckpt_path", "output_dir", "cam_type", "dataloader_num_workers"):
    parser.add_argument("--" + option, required=True)
args = parser.parse_args()
out = Path(args.output_dir) / ("cam_type" + args.cam_type)
out.mkdir(parents=True)
shutil.copyfile(Path(args.dataset_path) / "videos/source.mp4", out / "video0.mp4")
""", encoding="utf-8")
    return checkout


def model_fixture(image_file):
    # A contract test double, confined to the isolated test server.
    image = json.loads(Path(image_file).read_text(encoding="utf-8"))
    for line in sys.stdin:
        request = json.loads(line)
        assert request["missing_camera_ids"] == ["unavailable"]
        assert request["target"]["position_flu_m"][0] < 0
        (camera,) = request["cameras"]
        assert camera["sensor_id"] == "cam_front_rgbd"
        assert camera["frames"][-1]["age_ms"] == 0
        print(wire_json({"request_id": request["request_id"], "frame": image}), flush=True)


async def verify(base, directory):
    async with asyncio.timeout(6):
        while True:
            try:
                async with socket(base, "/stream") as client:
                    demo = await until(client, frame_from("simulation"))
                break
            except OSError:
                await asyncio.sleep(0.05)
    image = demo["frame"]
    assert image["width"] == 384 and image["height"] == 216
    capture = directory / "camera.jsonl"
    await record(base, capture, 12.0, ["cam_front_rgbd"])
    dataset = directory / "dataset"
    result = directory / "result"
    await asyncio.to_thread(prepare_recam, capture, dataset, camera="cam_front_rgbd",
                            start_frame=0, caption="Synthetic test scene.")
    await asyncio.to_thread(run_recam, make_test_runtime(directory), sys.executable,
                            dataset, result, 7, None)
    assert len(json.loads((result / "run.json").read_text())["source_capture"]["timestamps_ms"]) == 81

    async with socket(base, "/stream") as client, socket(base, "/ingest") as publisher:
        bad_frame = {key: image[key] for key in ("width", "height", "jpeg_b64", "provider")}
        bad_frame.update(source="replay", width=1)
        await publisher.send(wire_json({"type": "chase_frame", "version": 1, "frame": bad_frame}))
        rejection = json.loads(await publisher.recv())
        assert rejection["type"] == "error" and "dimensions" in rejection["message"]
        play = asyncio.create_task(replay(base, result / "chase.mp4", fps=10,
                                          loop=False, provider_name="test-playback"))
        try:
            played = await until(client, frame_from("replay"))
            assert played["frame"]["provider"] == "test-playback"
        finally:
            play.cancel()
            outcome = (await asyncio.gather(play, return_exceptions=True))[0]
            if isinstance(outcome, Exception):
                raise outcome
        fixture = directory / "image.json"
        fixture.write_text(wire_json({key: image[key] for key in ("width", "height", "jpeg_b64")}),
                           encoding="utf-8")
        args = SimpleNamespace(
            ws=base, command=[sys.executable, "-m", "scripts.smoke_chase", "--fixture", str(fixture)],
            provider="test-model-process", camera=["cam_front_rgbd", "unavailable"], history=4, hz=8,
            skew_ms=100, history_ms=900, max_age_ms=1500, model_timeout=3, distance=2.4, height=1.28, fov=65,
        )
        live = asyncio.create_task(run_live(args))
        try:
            output = await until(client, frame_from("model"))
            assert output["frame"]["provider"] == args.provider
            assert output["frame"]["capture_timestamp_ms"] > 0
            snapshot = await until(client, lambda event: event.get("type") == "snapshot")
            assert snapshot["mock_enabled"] and snapshot["source"] == "mock"
            assert snapshot["sensors"]["epoch"] == output["frame"]["sensor_epoch"]
        finally:
            live.cancel()
            outcome = (await asyncio.gather(live, return_exceptions=True))[0]
            if isinstance(outcome, Exception):
                raise outcome
    print("PASS: simulation, RGB recording, ReCam wrapper fixture, MP4 replay, NDJSON provider, missing camera, and independent scene state")


def main():
    backend = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT / "backend/target/debug/gta-preview-server"
    with tcp.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    env = dict(os.environ, PREVIEW_BIND=f"127.0.0.1:{port}", PREVIEW_MOCK="1", PREVIEW_CHASE_DEMO="1")
    env.pop("PREVIEW_SENSOR_CONFIG", None)
    with tempfile.TemporaryDirectory(prefix="preview-chase-test-") as folder:
        with subprocess.Popen([str(backend)], env=env, cwd=ROOT) as server:
            try:
                asyncio.run(verify(f"ws://127.0.0.1:{port}", Path(folder)))
            finally:
                server.terminate()
                server.wait(timeout=3)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--fixture":
        model_fixture(sys.argv[2])
    else:
        main()
