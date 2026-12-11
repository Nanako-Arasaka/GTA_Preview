"""Install and run the published ReCamMaster video model on a CUDA host."""

import argparse
import asyncio
import csv
import ctypes
import hashlib
import json
import platform
import shutil
import subprocess
import sys
import tempfile
import time
import venv
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
UPSTREAM = "https://github.com/KlingAIResearch/ReCamMaster.git"
CODE_REVISION = "fcf98bc86e876bb534518cd99e8a65b282f0f16e"
WAN = "Wan-AI/Wan2.1-T2V-1.3B"
WAN_REVISION = "37ec512624d61f7aa208f7ea8140a131f93afc9a"
RECAM = "KlingTeam/ReCamMaster-Wan2.1"
RECAM_REVISION = "4f3f7391743dfd25067ab27e0f1eb8928d11b91d"
WAN_FILES = (
    ("diffusion_pytorch_model.safetensors", 5_676_070_424),
    ("models_t5_umt5-xxl-enc-bf16.pth", 11_361_920_418),
    ("Wan2.1_VAE.pth", 507_609_880),
    ("google/umt5-xxl/special_tokens_map.json", 6_623),
    ("google/umt5-xxl/spiece.model", 4_548_313),
    ("google/umt5-xxl/tokenizer.json", 16_837_417),
    ("google/umt5-xxl/tokenizer_config.json", 61_728),
)
RECAM_FILES = (("step20000.ckpt", 2_981_094_906),)
TORCH_INDEX = "https://download.pytorch.org/whl/cu128"
TORCH_VERSION = "2.8.0"
VISION_VERSION = "0.23.0"
DEFAULT_CAPTION = "A moving camera recording the surroundings along its path."


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--video", type=Path, help="local input video (default: one bundled upstream example)")
    source.add_argument("--capture", type=Path, help="GTA Preview recording in JSONL")
    source.add_argument("--stream", metavar="WS_BASE", help="record RGB from an active GTA Preview producer")
    parser.add_argument("--camera", default="cam_front_rgbd", help="camera id for JSONL or stream input")
    parser.add_argument("--seconds", type=float, default=15, help="stream capture duration")
    parser.add_argument("--start", type=float, default=0, help="starting time in seconds for a video")
    parser.add_argument("--start-frame", type=int, default=0, help="starting frame for a capture")
    parser.add_argument("--fps", type=float, help="sampling rate for video input (default: source rate)")
    parser.add_argument("--caption", help="short description of the actual video")
    parser.add_argument("--cam-type", type=int, choices=range(1, 11), default=7, help="upstream camera preset")
    parser.add_argument("--cache", type=Path, default=PROJECT_ROOT / "artifacts/edge-model")
    parser.add_argument("--runtime-python", help="use an existing CUDA Python environment without installing into it")
    parser.add_argument("--preview", metavar="WS_BASE", help="loop the rendered video in an active GTA Preview service")
    checks = parser.add_mutually_exclusive_group()
    checks.add_argument("--dry-run", action="store_true", help="print the pinned model and planned input without setup")
    checks.add_argument("--check", action="store_true", help="check the host's CUDA driver without setup")
    parser.add_argument("--_worker", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if not 0.1 <= args.seconds <= 3600 or not 0 <= args.start < float("inf") or args.start_frame < 0:
        parser.error("invalid capture duration or start position")
    if args.fps is not None and not 1 <= args.fps <= 120:
        parser.error("--fps must be between 1 and 120")
    return parser, args


def plan(args):
    return {
        "mode": "offline camera-conditioned video inference",
        "input": str(args.video or args.capture or args.stream or "upstream example"),
        "code": {"repository": UPSTREAM, "revision": CODE_REVISION},
        "weights": {WAN: WAN_REVISION, RECAM: RECAM_REVISION},
        "weight_bytes": sum(size for _, size in (*WAN_FILES, *RECAM_FILES)),
        "camera_preset": args.cam_type,
        "cache": str(args.cache.resolve()),
    }


def check_host(runtime_python):
    if platform.system() != "Linux":
        raise ValueError("this ReCamMaster launcher uses Linux with an NVIDIA CUDA GPU")
    if platform.machine() != "x86_64" and not runtime_python:
        raise ValueError("on Linux ARM, provide a compatible CUDA Python with --runtime-python")
    if not runtime_python and sys.version_info[:2] not in {(3, 11), (3, 12)}:
        raise ValueError("set GTA_EDGE_PYTHON to Python 3.11 or 3.12 to create the CUDA runtime")
    try:
        driver = ctypes.CDLL("libcuda.so.1")
    except OSError as error:
        raise ValueError("NVIDIA CUDA driver library libcuda.so.1 is unavailable") from error
    visible = ctypes.c_int()
    if driver.cuInit(0) != 0 or driver.cuDeviceGetCount(ctypes.byref(visible)) != 0 or visible.value == 0:
        raise ValueError("the NVIDIA driver cannot see a CUDA device in this environment")
    return visible.value


def ensure_checkout(cache):
    checkout = cache / f"ReCamMaster-{CODE_REVISION[:12]}"
    if not checkout.exists():
        with tempfile.TemporaryDirectory(prefix=".recam-code-", dir=cache) as temp:
            tree = Path(temp) / "repo"
            subprocess.run(["git", "init", "--quiet", str(tree)], check=True)
            subprocess.run(["git", "-C", str(tree), "fetch", "--quiet", "--depth=1", UPSTREAM, CODE_REVISION],
                           check=True)
            subprocess.run(["git", "-C", str(tree), "checkout", "--quiet", "--detach", CODE_REVISION],
                           check=True)
            tree.rename(checkout)
    revision = subprocess.check_output(["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True).strip()
    if revision != CODE_REVISION or not (checkout / "inference_recammaster.py").is_file():
        raise ValueError(f"unexpected upstream version in {checkout}; use a fresh --cache path")
    return checkout


def ensure_runtime(cache, existing):
    if existing:
        path = shutil.which(existing)
        if not path:
            raise ValueError(f"Python interpreter unavailable: {existing}")
        return Path(path).absolute()
    requirements = PROJECT_ROOT / "chase/edge-model-requirements.txt"
    digest = hashlib.sha256(requirements.read_bytes() + requirements.with_name("requirements.txt").read_bytes()
                            + (PROJECT_ROOT / "examples/requirements.txt").read_bytes()).hexdigest()[:12]
    runtime = cache / f"py{sys.version_info.major}{sys.version_info.minor}-torch{TORCH_VERSION}-{digest}"
    python = runtime / "bin/python"
    ready = runtime / ".ready"
    if not ready.is_file() or not python.is_file():
        print(f"Setting up a CUDA runtime in {runtime}", flush=True)
        venv.EnvBuilder(with_pip=True).create(runtime)
        pip = [str(python), "-m", "pip", "install", "--disable-pip-version-check", "--no-cache-dir"]
        subprocess.run([*pip, "--index-url", TORCH_INDEX, f"torch=={TORCH_VERSION}",
                        f"torchvision=={VISION_VERSION}"], check=True)
        subprocess.run([*pip, "-r", str(requirements)], check=True)
        subprocess.run([str(python), "-m", "pip", "check"], check=True)
        ready.touch()
    return python


def ensure_weights(checkout):
    from huggingface_hub import hf_hub_download

    sets = (
        (WAN, WAN_REVISION, checkout / "models" / WAN, WAN_FILES),
        (RECAM, RECAM_REVISION, checkout / "models/ReCamMaster/checkpoints", RECAM_FILES),
    )
    for repo, revision, root, files in sets:
        for name, size in files:
            local = root / name
            if local.is_file() and local.stat().st_size == size:
                continue
            print(f"Fetching {repo}/{name} ({size / 1e9:.2f} GB)", flush=True)
            downloaded = Path(hf_hub_download(
                repo_id=repo, revision=revision, filename=name, local_dir=root, token=False,
            ))
            if downloaded.stat().st_size != size:
                raise ValueError(f"unexpected byte count for {downloaded}; verify the model download")


def example_input(checkout):
    root = checkout / "example_test_data"
    with (root / "metadata.csv").open(newline="", encoding="utf-8-sig") as file:
        for entry in csv.DictReader(file):
            name = entry["file_name"]
            if Path(name).name == name and (root / "videos" / name).is_file():
                return root / "videos" / name, entry["text"]
    raise ValueError("upstream example data is missing; specify --video or --capture")


def run_job(args, checkout):
    import fcntl
    import torch

    from .media import prepare_recam, prepare_recam_video, replay, run_recam
    from .stream import record

    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported(including_emulation=False):
        raise ValueError("ReCamMaster requires a CUDA PyTorch runtime with a native BF16 GPU")
    # Check the pinned code's import path before fetching gigabytes of weights.
    subprocess.run([sys.executable, "-c", "import inference_recammaster"], cwd=checkout, check=True)
    device = torch.cuda.get_device_properties(0)
    print(f"CUDA: {device.name}, {device.total_memory / 2**30:.1f} GiB VRAM; torch {torch.__version__}", flush=True)
    cache = args.cache.resolve()
    with (cache / ".setup.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        ensure_weights(checkout)

    runs = cache / "runs"
    runs.mkdir(exist_ok=True)
    job = Path(tempfile.mkdtemp(prefix="recam-", dir=runs))
    dataset = job / "dataset"
    recording = args.capture
    if args.stream:
        recording = job / "input.jsonl"
        asyncio.run(record(args.stream, recording, args.seconds, [args.camera]))
    if recording:
        prepare_recam(recording.resolve(), dataset, camera=args.camera, start_frame=args.start_frame,
                      caption=args.caption or DEFAULT_CAPTION)
    else:
        video, caption = (args.video.resolve(), DEFAULT_CAPTION) if args.video else example_input(checkout)
        prepare_recam_video(video, dataset, start=args.start, fps=args.fps, caption=args.caption or caption,
                            scene_source="video_file" if args.video else "upstream_example")

    started = time.monotonic()
    output = job / "generated"
    run_recam(checkout, sys.executable, dataset, output, args.cam_type, None)
    (job / "execution.json").write_text(json.dumps({
        **plan(args), "torch": torch.__version__, "cuda": torch.version.cuda,
        "device": device.name, "vram_bytes": device.total_memory,
        "inference_and_encoding_s": round(time.monotonic() - started, 3),
    }, indent=2) + "\n", encoding="utf-8")
    print(f"Model output: {output / 'chase.mp4'}", flush=True)
    if args.preview:
        asyncio.run(replay(args.preview, output / "chase.mp4", fps=10, loop=True,
                           provider_name="ReCamMaster-Wan2.1"))


def main():
    parser, args = parse_args()
    try:
        if args.dry_run:
            print(json.dumps(plan(args), indent=2))
            return
        if args._worker:
            checkout = args.cache.resolve() / f"ReCamMaster-{CODE_REVISION[:12]}"
            run_job(args, checkout)
            return
        count = check_host(args.runtime_python)
        if args.check:
            print(f"CUDA driver sees {count} device(s). Model execution requires a native BF16 GPU.")
            return
        for path in (args.video, args.capture):
            if path and not path.is_file():
                raise ValueError(f"input file does not exist: {path}")
        import fcntl

        cache = args.cache.resolve()
        cache.mkdir(parents=True, exist_ok=True)
        with (cache / ".setup.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            ensure_checkout(cache)
            python = ensure_runtime(cache, args.runtime_python)
        subprocess.run([str(python), "-m", "chase.edge_model", *sys.argv[1:], "--_worker"], check=True)
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except (OSError, ValueError, RuntimeError, ImportError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"edge model: {error}\n")


if __name__ == "__main__":
    main()
