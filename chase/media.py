"""Pack a real camera clip for ReCamMaster and play MP4 results into GTA Preview."""

import asyncio
import base64
import csv
import json
import math
import os
import shutil
import statistics
import subprocess
import tempfile
from contextlib import closing
from pathlib import Path

from .stream import MAX_JPEG_BYTES, clip_frames, image_fields, publish, rgb_bytes, socket

WIDTH, HEIGHT = 832, 480
RECAM_FRAMES = 81
VIDEO_FILTER = (
    f"scale={WIDTH}:{HEIGHT}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
    f"pad={WIDTH}:{HEIGHT}:(ow-iw)/2:(oh-ih)/2"
)


def ffmpeg():
    executable = os.environ.get("PREVIEW_FFMPEG") or shutil.which("ffmpeg")
    if executable:
        return executable
    try:
        from imageio_ffmpeg import get_ffmpeg_exe
    except ImportError as error:
        raise ValueError("install FFmpeg or chase/requirements.txt for the media commands") from error
    return get_ffmpeg_exe()


def write_mp4(command, frames, output):
    with subprocess.Popen(command, stdin=subprocess.PIPE) as process:
        try:
            for frame in frames:
                process.stdin.write(rgb_bytes(frame))
            process.stdin.close()
            if process.wait() != 0:
                raise ValueError(f"FFmpeg failed to encode {output}")
        except BaseException:
            process.kill()
            raise


def prepare_recam(capture: Path, output: Path, *, camera, start_frame, caption):
    if output.exists():
        raise FileExistsError(output)
    frames = clip_frames(capture, camera, start_frame, RECAM_FRAMES)
    timestamps = [frame["timestamp_ms"] for frame in frames]
    gaps = [right - left for left, right in zip(timestamps, timestamps[1:])]
    fps = round(min(120, max(1, 1000 / statistics.median(gaps))), 4)
    intrinsics = frames[0]["intrinsics"]
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".recam-", dir=output.parent) as temp:
        dataset = Path(temp) / "dataset"
        video = dataset / "videos" / "source.mp4"
        video.parent.mkdir(parents=True)
        write_mp4([
            ffmpeg(), "-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pixel_format", "rgb24",
            "-video_size", f'{intrinsics["width"]}x{intrinsics["height"]}', "-framerate", str(fps),
            "-i", "-", "-vf", VIDEO_FILTER, "-an", "-c:v", "libx264", "-crf", "17",
            "-pix_fmt", "yuv420p", str(video),
        ], frames, video)
        with (dataset / "metadata.csv").open("w", encoding="utf-8", newline="") as file:
            csv.writer(file).writerows([["file_name", "text"], [video.name, caption]])
        (dataset / "capture.json").write_text(json.dumps({
            "version": 1,
            "sensor_id": camera,
            "sensor_epoch": frames[0]["epoch"],
            "scene_source": frames[0]["scene_source"],
            "recording": str(capture),
            "encoded_fps": fps,
            "max_capture_gap_ms": max(gaps),
            "timestamps_ms": timestamps,
            "base_poses_flu": [frame["base_pose"] for frame in frames],
            "source_intrinsics": intrinsics,
            "source_extrinsics": frames[0]["extrinsics"],
        }, indent=2) + "\n", encoding="utf-8")
        dataset.rename(output)
    print(f"{output / 'videos' / 'source.mp4'}  ({len(frames)} RGB frames, ~{fps:g} fps)")


def prepare_recam_video(source: Path, output: Path, *, start, fps, caption, scene_source):
    """Encode one stock-length ReCamMaster clip from an ordinary local video."""
    if output.exists():
        raise FileExistsError(output)
    if fps is None:
        from imageio_ffmpeg import read_frames

        with closing(read_frames(str(source))) as reader:
            fps = float(next(reader)["fps"])
    if not math.isfinite(fps) or not 1 <= fps <= 120:
        raise ValueError("unknown input frame rate; specify --fps between 1 and 120")

    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".recam-", dir=output.parent) as temp:
        dataset = Path(temp) / "dataset"
        video = dataset / "videos" / "source.mp4"
        video.parent.mkdir(parents=True)
        progress = subprocess.run([
            ffmpeg(), "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1",
            "-ss", str(start), "-i", str(source), "-map", "0:v:0", "-an",
            "-vf", f"fps={fps},{VIDEO_FILTER}", "-frames:v", str(RECAM_FRAMES),
            "-c:v", "libx264", "-crf", "17", "-pix_fmt", "yuv420p", str(video),
        ], check=True, stdout=subprocess.PIPE, text=True).stdout
        counts = [int(line.split("=", 1)[1]) for line in progress.splitlines() if line.startswith("frame=")]
        found = counts[-1] if counts else 0
        if found != RECAM_FRAMES:
            raise ValueError(f"need {RECAM_FRAMES} frames after {start:g}s at {fps:g} fps; found {found}")
        with (dataset / "metadata.csv").open("w", encoding="utf-8", newline="") as file:
            csv.writer(file).writerows([["file_name", "text"], [video.name, caption]])
        (dataset / "capture.json").write_text(json.dumps({
            "version": 1, "scene_source": scene_source, "video": str(source),
            "start_seconds": start, "encoded_fps": fps, "frames": RECAM_FRAMES,
        }, indent=2) + "\n", encoding="utf-8")
        dataset.rename(output)


def run_recam(root: Path, python, dataset: Path, output: Path, cam_type, checkpoint: Path | None):
    if output.exists():
        raise FileExistsError(output)
    script = root / "inference_recammaster.py"
    checkpoint = checkpoint or root / "models" / "ReCamMaster" / "checkpoints" / "step20000.ckpt"
    base = root / "models" / "Wan-AI" / "Wan2.1-T2V-1.3B"
    required = [
        script, checkpoint, dataset / "metadata.csv", dataset / "videos" / "source.mp4",
        dataset / "capture.json", root / "example_test_data" / "cameras" / "camera_extrinsics.json",
        base / "diffusion_pytorch_model.safetensors", base / "models_t5_umt5-xxl-enc-bf16.pth",
        base / "Wan2.1_VAE.pth",
    ]
    missing = [str(path) for path in required if not path.is_file()]
    if missing:
        raise ValueError("missing ReCamMaster setup or prepared clip:\n" + "\n".join(missing))
    binary = shutil.which(python)
    if not binary:
        raise ValueError(f"cannot find the ReCamMaster Python interpreter: {python}")
    meta = json.loads((dataset / "capture.json").read_text(encoding="utf-8"))
    fps = meta["encoded_fps"]
    if not isinstance(fps, (int, float)) or not math.isfinite(fps) or not 1 <= fps <= 120:
        raise ValueError("invalid capture frame rate")
    media = ffmpeg()
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".inference-", dir=output.parent) as temp:
        results = Path(temp) / "results"
        results.mkdir()
        subprocess.run([
            str(Path(binary).absolute()), str(script), "--dataset_path", str(dataset),
            "--ckpt_path", str(checkpoint), "--output_dir", str(results / "upstream"),
            "--cam_type", str(cam_type), "--dataloader_num_workers", "0",
        ], cwd=root, check=True)
        original = results / "upstream" / f"cam_type{cam_type}" / "video0.mp4"
        if not original.is_file():
            raise ValueError(f"ReCamMaster did not write {original.name}")
        subprocess.run([
            media, "-hide_banner", "-loglevel", "error", "-i", str(original),
            "-vf", f"settb=AVTB,setpts=N/({fps}*TB)", "-r", str(fps), "-an", "-c:v", "libx264",
            "-crf", "17", "-pix_fmt", "yuv420p", str(results / "chase.mp4"),
        ], check=True)
        (results / "run.json").write_text(json.dumps({
            "provider": "ReCamMaster-Wan2.1",
            "camera_preset": cam_type,
            "checkpoint": str(checkpoint),
            "source_capture": meta,
        }, indent=2) + "\n", encoding="utf-8")
        results.rename(output)
    print(output / "chase.mp4")


async def jpegs(stdout):
    # The FFmpeg mjpeg encoder writes a single image per SOI/EOI pair.
    buffer = bytearray()
    while block := await stdout.read(64 * 1024):
        buffer.extend(block)
        while (end := buffer.find(b"\xff\xd9")) >= 0:
            end += 2
            image = bytes(buffer[:end])
            del buffer[:end]
            if len(image) > MAX_JPEG_BYTES or not image.startswith(b"\xff\xd8"):
                raise ValueError("malformed or oversized FFmpeg JPEG")
            yield image
        if len(buffer) > MAX_JPEG_BYTES:
            raise ValueError("FFmpeg output exceeded the JPEG frame limit")
    if buffer:
        raise ValueError("incomplete JPEG at end of replay")


async def replay(base, video: Path, *, fps, loop, provider_name):
    if not video.is_file():
        raise ValueError(f"video does not exist: {video}")
    ffmpeg_args = [ffmpeg(), "-hide_banner", "-loglevel", "error"]
    if loop:
        ffmpeg_args.extend(["-stream_loop", "-1"])
    ffmpeg_args.extend([
        "-i", str(video), "-map", "0:v:0", "-an",
        "-vf", f"fps={fps},{VIDEO_FILTER}", "-q:v", "4", "-c:v", "mjpeg",
        "-f", "image2pipe", "-",
    ])
    async with socket(base, "/ingest") as ingest:
        process = await asyncio.create_subprocess_exec(*ffmpeg_args, stdout=asyncio.subprocess.PIPE)
        timer = asyncio.get_running_loop()
        deadline = timer.time()
        count = 0
        try:
            async for jpeg in jpegs(process.stdout):
                await asyncio.sleep(max(0, deadline - timer.time()))
                frame = image_fields(provider_name, "replay", WIDTH, HEIGHT, base64.b64encode(jpeg).decode("ascii"))
                await publish(ingest, frame)
                count += 1
                deadline = max(deadline + 1 / fps, timer.time())
            if await process.wait() != 0 or count == 0:
                raise ValueError("FFmpeg could not decode a replay frame")
        finally:
            if process.returncode is None:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
                # Drain the pipe so subprocess shutdown cannot block on a full buffer.
                await process.communicate()
    print(f"published {count} replay frames")
