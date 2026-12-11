# 生成式追尾的可行性与实施

## 结论

主链路采用相机条件视频生成。模型读取带采集时间的 RGB 历史和目标机位，输出一段目标视角视频。优先验证固定在 Go2 后上方的机位。现有 RGB-D 和雷达可提供额外线索。真实相机画质按低照、抖动、曝光跳变、错帧和缺路来设计。

2026 年 12 月 11 日，公开路线足以支持离线质量验证，也给出了实时架构。可在本地复现的链路包括录制、模型调用适配、视频回放和流式模型接入。Go2 真机画质、端侧生成帧率和端到端延迟仍需要录像、目标设备和实际权重跑出结果。

## 公开证据与选型

| 路线 | 已确认的能力 | 在本项目的用途 |
| --- | --- | --- |
| Tesla Reality View | FSD V15.0.1 首发。约 10 亿参数的条件 MeanFlow 视频分支复用驾驶系统的 UVE 特征，按 8 帧一段输出 36 fps 格式。Musk 披露使用 AI4 SoC B 的半个 TRIP 单元，现有延迟受算力限制。 | 共享编码、有限历史、分段生成的架构参考。座舱生成权重及 Go2 对应性能仍待验证。 |
| ReCamMaster-Wan2.1 | 有公开实现与权重，基于 Wan2.1 1.3B。上游 CUDA 脚本按 81 帧、50 步运行，采用预设轨迹并以首帧为原点。公开底模和论文原版底模不同。 | 首轮输入直接用真机原片，比较不同相机移动幅度和条件质量。固定偏移追尾从首帧开始的能力仍要另测。 |
| Vista4D | 由普通 RGB 估计时变几何，根据指定机位生成视频。训练使用带重建误差的数据。公开两个基于 Wan2.1 14B 的版本。 | 有 NVIDIA 资源时用作固定偏移视角的离线画质对照。 |
| LiveView | 读取流式视频，以过去和当前帧进行少步数生成。论文在 H20 环境报告 10 fps，位姿估计需要另一块 GPU，首帧在秒级。公开仓库目前将推理代码和权重列为待发布。 | 实时学生模型和历史缓存的参考。 |
| DashSplat / StreetNVS | 可生成类似追尾效果。DashSplat 记录了重建、生成与播放的不同耗时。StreetNVS 的默认例程要求已准备的多传感器条件，其 README 建议至少 64 GB 显存。 | 回放画质和错误案例对照。现有真机数据质量是选型的一部分。 |

[FSD V15 发布说明](https://x.com/TeslaSI/status/2124229673056113100) · [车端模型与调度](https://x.com/elonmusk/status/2124458557525397780) · [AI4 TRIP](https://x.com/elonmusk/status/2124459444620628193) · [ReCamMaster](https://github.com/KlingAIResearch/ReCamMaster) · [Vista4D](https://github.com/Eyeline-Labs/Vista4D) · [LiveView 论文](https://arxiv.org/html/2611.20461) · [LiveView 发布状态](https://github.com/XYC-fly/LiveView) · [DashSplat 测量](https://github.com/R44VC0RP/dashsplat#how-long-it-takes) · [StreetNVS](https://github.com/StreetNVS/StreetNVS)

## 从输入到显示

```mermaid
flowchart LR
  A[原始 RGB 与采集时间] --> B[按相机保留最新历史]
  B --> C[模型进程]
  T[机身坐标系的目标机位] --> C
  C --> D[JPEG 追尾帧]
  D --> E[Rust 最新帧缓存]
  E --> F[浏览器追尾视频]
  B --> R[原始录像 JSONL]
  R --> O[ReCamMaster 离线质量试验]
  O --> D
```

- Python 保留各路最近的 RGB 帧，按采集时间选输入。缺路或时间差超出范围时仍提交其它可用路，输入同时包含各帧年龄、粗位姿和相机信息。单路可运行。模型可选择返回空帧。
- 模型进程跨请求驻留，每次只有一个请求在途。等待推理期间持续接收新输入。新输出如果过期或所属传感器纪元已切换，直接丢弃。
- Rust 为视频维护独立序号和最新一帧。浏览器以单个异步解码任务更新画面，标注模拟参考、文件回放或模型输出。渲染端保留原有三维场景供切换。
- 第一个实时目标机位相对 `base_link` 为后方 2.4 m、上方 1.28 m，朝机身前方 0.6 m 注视。命令行可调整后方距离、高度和水平视场。视频可包含模型提供的机身像素。现有 Go2 URDF 仍由三维模式渲染。

## 在本机看内置演示

两个终端从仓库根目录运行。

```sh
PREVIEW_CHASE_DEMO=1 cargo run --manifest-path backend/Cargo.toml
npm --prefix frontend run dev
```

打开追尾视频可看到随 Mock 载具运动的模拟世界、地面、障碍物和简化四足载具。此画面由虚拟相机渲染，供验证整条显示链路。页面左下方标注「模拟参考」。切换底部的「三维场景」可返回原预览。 [打开演示](http://127.0.0.1:5173/?view=chase)

## 录制、离线模型与回放

### 一键运行 ReCamMaster

首个可下载的模型选用 ReCamMaster-Wan2.1，基于 Wan2.1 1.3B。启动脚本锁定上游代码和两套权重的版本，包含原始视频准备、调用真实模型、视频重定时与可选回放。它使用公开实现的 81 帧、50 步离线路径和相机运动预设。默认预设 7 为抬高机位并旋转。固定追尾偏移和实时性能需要另行验证。 [公开代码与预设](https://github.com/KlingAIResearch/ReCamMaster) · [模型权重](https://huggingface.co/KlingTeam/ReCamMaster-Wan2.1)

```sh
# 无需 Go2，跑上游公开样例，成功后打印生成视频的本地路径。
bash scripts/run_edge_model.sh

# 用本地录像，默认沿用原帧率。--start 选择片段起点。
bash scripts/run_edge_model.sh --video /path/to/go2.mp4 --start 2

# 从已经接入 Go2 RGB 的预览服务采 15 秒，再生成与回放。
bash scripts/run_edge_model.sh --stream ws://127.0.0.1:9001 \
  --camera cam_front_rgbd --preview ws://127.0.0.1:9001
```

- 默认环境为 Linux x86_64、Python 3.11 或 3.12 和支持原生 BF16 的 NVIDIA GPU。脚本使用 CUDA 12.8 版 PyTorch。对于已配好兼容 PyTorch 及依赖的 Linux ARM 运行环境，可显式传入 `--runtime-python /path/to/bin/python`。目标设备的显存峰值、耗时和 Jetson 兼容性待实测。
- 首次需要联网取回模型和 Python 依赖。模型文件约 20.5 GB，安装运行环境还需要磁盘空间。默认在 `artifacts/edge-model/` 缓存，不修改全局 Python 环境。录像与生成均在运行脚本的主机处理。可用 `--cache` 指定其它位置。
- 无安装检查用 `bash scripts/run_edge_model.sh --dry-run`。在目标机检查 CUDA 驱动用 `--check`。实际运行生成 `runs/recam-*/generated/chase.mp4` 和 `execution.json`，后者记录模型版本、显卡、显存和耗时。用 `--preview` 发布的结果标注为文件回放。
- 公开视频运行时与真实权重仅在目标机执行。当前开发机验证了设备预检查、版本锁定、MP4 输入及模型调用联调。

### 分步录制与运行

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r chase/requirements.txt

# 采集 12 秒。省略 --camera 时记录所有有 RGB 的传感器。
.venv/bin/python -m chase record artifacts/run-01.jsonl --seconds 12 --camera cam_front_rgbd
.venv/bin/python -m chase inspect artifacts/run-01.jsonl

# 选连续 81 张原始帧。描述应和录制内容一致。
.venv/bin/python -m chase prepare-recam artifacts/run-01.jsonl artifacts/run-01-recam \
  --camera cam_front_rgbd --caption 'A moving camera showing the surroundings of a small robot.'

# 在按上游说明装好 CUDA 运行时和模型权重的主机运行。
.venv/bin/python -m chase run-recam artifacts/run-01-recam artifacts/run-01-generated \
  --root /path/to/ReCamMaster --python /path/to/recam-venv/bin/python --cam-type 7

# 也可以回放任意本地视频。退出回放请按 Ctrl+C。
.venv/bin/python -m chase replay artifacts/run-01-generated/chase.mp4 --provider ReCamMaster --loop
```

`prepare-recam` 保留 `capture.json` 中每帧的原始时间和位姿。输入视频使用该片段的中位采样间隔进行定帧率封装，保留原画幅并按需要补边。时间缺口仍留在记录中。上游输出的 30 fps 文件保留在 `upstream/`，`chase.mp4` 按输入片段帧率重定时，便于按帧比较。

时序检查按传感器纪元报告各路平均帧率、P95 帧间隔和最大间隔。有同步参考相机时，在同一段录制中保留它并加 `inspect --reference-camera <ID> --tolerance-ms 35`，报告各路有多少采集帧能找到时间相近的参考图像。

默认会使用系统 FFmpeg。安装 Python 依赖后也可用随包提供的 FFmpeg。可用 `PREVIEW_FFMPEG` 显式选择可执行文件。

### 接实时模型

```sh
.venv/bin/python -m chase live --provider my-video-model \
  --camera cam_front_rgbd --camera cam_left --camera cam_right --camera cam_rear \
  --hz 8 -- /path/to/model-runtime/bin/python /path/to/provider.py
```

实时进程以 stdin/stdout 的 JSON 行协议接入，可在 stdout 返回空帧来表示输入不足。模型日志走 stderr。默认容许最多 100 ms 的跨路采集时差，最多四帧历史，并丢弃本机接到源帧后 1.5 秒以上才返回的结果。具体字段见 [模型接口](../protocol/README.md#推理进程接口)。

## 验证

```sh
cargo fmt --manifest-path backend/Cargo.toml --check
cargo test --manifest-path backend/Cargo.toml
cargo clippy --manifest-path backend/Cargo.toml --all-targets -- -D warnings
cargo build --manifest-path backend/Cargo.toml
npm --prefix frontend test
npm --prefix frontend run build
.venv/bin/python -m unittest scripts.test_chase
.venv/bin/python -m unittest scripts.test_edge_model
.venv/bin/python -m scripts.smoke_chase
```

端到端测试会启动隔离的本地服务，验证模拟视频、RGB 录制、离线模型调用参数、MP4 回放、缺一路相机时的推理接入和源状态隔离。推理进程与离线模型运行时使用测试替身。真机效果需执行下面的对照。

本地 Apple M5（16 GB）通过了上述联调。一次模拟测试在 12 秒内从前向相机收到 93 张 RGB，选出 81 张完成离线输入和回放验证。演示视频从追尾帧通道采样 72 张。当前工作区的 CUDA 模型和 Go2 实拍均待验证。

| 验收项 | 实拍方法 | 记录 |
| --- | --- | --- |
| 物体与透视 | 同时拍固定追尾参考，录直行、急转、近处墙角或人经过 | 漏掉与新增障碍的次数、参考视角中的位置偏差、地面和立面形变 |
| 低质与缺路 | 用原片，再分别测暗光、模糊、错帧、单路和侧后相机断流 | 首帧时间、可用输出比例、恢复时间、物体是否闪烁或拖影 |
| 时序一致性 | 固定机位连续观察同一障碍物进、出画面，比较原始时间戳 | 物体运动的错位、跳变、帧率、采集至绘制 P50/P95 |
| 端侧成本 | 同时开实际相机、网络和目标模型测一段稳定运行 | 设备、分辨率、分段长度、精度、每秒真实生成帧、峰值内存和温度 |

采集至绘制的浏览器 P95 使用最近最多 120 个成功绘制的模型帧，依赖采集端与服务器统一时钟。它包含视频推理、传输和解码等待的影响，以绘制调用为终点。对精确出屏时间的验收用外部摄像机同拍屏幕和可见事件。

首轮以几组固定机位配对片段验证物体与时间一致性，包含低质输入。画质合格后，使用相同训练条件把离线模型的任务蒸馏到少步数、有限历史的流式模型，在目标端设备上确定所需精度和帧率。
