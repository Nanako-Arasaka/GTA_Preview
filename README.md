# GTA Preview

独立的通用三维实时预览工程。实验代码推送状态，Rust 服务缓存与节流，Three.js 客户端提供第三人称平滑追尾视角与调试 HUD。内置 Mock 可直接运行，不依赖机器人、传感器或算法工程。

## 本地启动

需要 Rust stable（1.85+）、Node.js 22.12+ / 24.x / 26.x（建议使用受支持的 LTS 版本）、npm；外部推送示例另需 Python 3.11+。

终端 1：

```sh
cd backend
cargo run
```

终端 2：

```sh
cd frontend
npm ci
npm run dev
```

打开 <http://127.0.0.1:5173>。会看到沿圆形轨迹巡航的主体、环境点云、障碍物框和目标点。放入 Go2 资源后，主体会显示真实机身和对角小跑步态；加载期间及加载失败时使用原来的方块。左键拖拽/滚轮临时观察，松开 4 秒自动回正，按 **R** 或点击“回正视角”立即开始平滑回正。面板可调后方距离、高度、跟随响应（越高越快），并切换主体、环境、轨迹和调试标记。

三维场景需要 WebGL，追尾视频使用 2D 画布。默认只监听本机。端口 5173 被占用时 Vite 会直接报错。

## 生成式追尾

重启后端时设置 `PREVIEW_CHASE_DEMO=1`，打开 [追尾视频](http://127.0.0.1:5173/?view=chase)。会看到内置模拟追尾和画面来源标记。底部可在三维场景和追尾视频间切换。追尾视频可以接收本地文件回放或独立模型进程的输出。

```sh
PREVIEW_CHASE_DEMO=1 cargo run --manifest-path backend/Cargo.toml
```

录制原始 RGB、生成 ReCamMaster 输入、离线推理、回放和实时接入均由 `python -m chase` 提供。模型候选、复现步骤和真机验收写在 [生成式追尾调研与实施](docs/generative-chase.md)。工程约定见 [工程规范](AGENTS.md)。

### 一键运行公开模型

在有 NVIDIA CUDA 的 Linux x86_64 主机从仓库根目录运行。需要 Git 和带 `venv` 的 Python 3.11 或 3.12。

```sh
bash scripts/run_edge_model.sh
```

首次执行会在 `artifacts/edge-model/` 创建独立运行环境并下载约 20.5 GB 的固定版本权重。默认拿上游公开样例生成目标视角 MP4，完成后打印路径。用 `--video /path/to/go2.mp4` 或 `--capture /path/to/go2.jsonl` 换成自己的录像。该版本按片段离线推理。 [命令和设备说明](docs/generative-chase.md#一键运行-recammaster)

## Go2 模型资源

从官方 `unitree_ros` 仓库的 `robots/go2_description/` 复制以下资源，保留原始子目录和大小写。[官方模型目录](https://github.com/unitreerobotics/unitree_ros/tree/master/robots/go2_description)

```text
frontend/public/models/go2/
├── urdf/
│   └── go2_description.urdf
└── dae/
    ├── base.dae
    ├── hip.dae
    ├── thigh.dae
    ├── thigh_mirror.dae
    ├── calf.dae
    ├── calf_mirror.dae
    └── foot.dae
```

- 当前官方 URDF 引用 `package://go2_description/dae/...`，因此需要 `dae/`。如果换用引用 `meshes/` 或 STL 的版本，也复制对应网格以及 DAE 引用的贴图，并保留相对路径。前端支持 DAE 和 STL，入口是已经展开的 `.urdf` 文件。
- `urdf-loader` 将 `package://go2_description/` 映射到应用的 `models/go2/`。自定义 URDF 应使用包路径或相对于 URDF 的路径。Vite 将 `public/` 中的文件按原名提供，浏览器路径是 `<base>/models/go2/urdf/go2_description.urdf`。部署在子路径时配置 Vite 的 `base`，并重新构建。若模型回退，查看控制台警告和网络请求，确认资源响应是 URDF、网格或贴图文件。某些静态服务会对缺失文件返回 HTTP 200 和首页 HTML。
- URDF 以 X 为前、Z 为上。机身挂在场景主体下，通过 `Rx(-π/2)` 将模型局部 `(x,y,z)` 映射为 Three.js 的 `(x,z,-y)`。主体继续使用转换后的世界四元数，绿色指示线和机头都沿主体局部 +X。
- `pose.position` 对应 Go2 的 `base_link`。平地默认站姿每条腿使用 `[0, 0.8, -1.6]` 弧度，机身原点约为 `Z=0.32 m`，脚底接近 `Z=0`。Mock 根据官方腿连杆与足端碰撞球计算支撑高度。外部位姿使用推流提供的机身高度，以便显示离地或不同地形上的动作。
- 通用载具可使用 [方块模式](http://127.0.0.1:5173/?model=box)，直接加载原来的占位模型。`model=box` 可与 `ws` 查询参数一起使用。

## 架构与数据流

```mermaid
flowchart LR
  A[机器人 / 感知 / 控制算法] -->|JSON update · /ingest| B[输入校验与适配边界]
  M[Mock 120 Hz] --> C[最新状态缓存]
  B --> C
  C --> D[节流发布 · 默认 30 Hz]
  D --> E[watch 最新快照 · 有界背压]
  E -->|/stream| F[WebSocket 客户端 · 自动重连]
  E --> G[其他预览客户端]
  F --> H[协议校验 · FLU 坐标转换]
  H --> I[场景与图层管理]
  I --> J[阻尼追尾相机 · HUD]
```

后端只接收与转发通用状态，不耦合具体实验。输入更新是部分替换；缓存持续保留每个图层的最新值。发布器按固定频率序列化完整快照，所有客户端共享最新值。慢连接跳帧，发送超过 2 秒则关闭。外部合法更新自动接管 Mock，停止后保留最后画面；面板可重新开启 Mock。

前端对协议做运行时校验，集中完成坐标转换；按图层修订号更新几何缓冲，及时释放旧 GPU 资源。主体位姿做指数平滑，相机使用临界阻尼弹簧追随后上方目标，并独立平滑注视点。渲染与网络频率解耦。

## 多传感器预览

启动后在右侧打开「传感器」。五路槽位默认启用，可分别开关。上方开关控制相机视锥、雷达扫描范围、深度点云、雷达点云和相机投影面。D435i 卡片可在深度图和 RGB 之间切换，左、右、后相机各有一张实时 RGB 预览。障碍物线框通过「视角与图层」中的「障碍物 / 调试标记」控制。默认视锥和扫描线框缩短至最多 2.3 m，便于看清安装方向，点云对应配置中的实际量程。画面和点云也可在方块模式下预览。

| 槽位 | 默认方向 | Mock 数据 |
|---|---|---|
| `cam_front_rgbd` | 前方略向下 | 对齐 RGB、深度图、反投影点云 |
| `lidar_front_l1` | 前部安装，360° 水平扫描 | 局部点云 |
| `cam_left` / `cam_right` / `cam_rear` | 左 / 右 / 后 | RGB 预览和可选投影平面 |

Mock 的位姿和步态以 120 Hz 更新，五路传感器以约 8 Hz 观察同一组地面和障碍物。外参内置于默认配置文件。要自定义，可从项目根目录执行以下命令，然后编辑复制出的 JSON。服务端每秒检查一次，有效修改会作为整套配置切换并清除旧帧，运行中遇到无效文件会继续使用上一次有效配置。 [默认五路配置](protocol/examples/sensors.json)

```sh
cp protocol/examples/sensors.json sensors.local.json
PREVIEW_SENSOR_CONFIG=./sensors.local.json cargo run --manifest-path backend/Cargo.toml
```

配置使用 sensor FLU 到 `base_link` 的刚体外参。采集帧包含采样时的机身位姿，前端使用它把传感器点和图像平面挂到世界坐标。实时视锥跟随平滑后的机身。配置结构、轴向公式和推流示例见 [传感器协议](protocol/README.md#传感器配置与数据帧)。

## 目录

```text
GTA_Preview/
├── .gitignore
├── README.md
├── backend/
│   ├── Cargo.toml
│   ├── Cargo.lock
│   └── src/
│       ├── main.rs              # 启动、配置、固定频率发布与退出
│       ├── protocol.rs          # 协议类型、边界与数值校验
│       ├── state.rs             # 部分更新、最新状态与图层修订
│       ├── transport.rs         # /stream、/ingest、ack、心跳与发送超时
│       ├── mock.rs              # 120 Hz 位姿、对角小跑 + 静态图层
│       ├── mock_sensors.rs      # 从同一组障碍物和地面模拟相机与雷达
│       ├── sensors.rs           # 传感器配置、热更新与帧校验
│       ├── publish.rs           # 限频发布姿态和各槽位的最新帧
│       └── adapters/
│           └── mod.rs           # 机器狗、深度相机、雷达的接入边界
├── frontend/
│   ├── package.json
│   ├── package-lock.json
│   ├── tsconfig.json
│   ├── vite.config.ts           # 本地 WebSocket 代理
│   ├── index.html
│   └── src/
│       ├── main.ts              # 应用生命周期与渲染循环
│       ├── protocol.ts          # 运行时校验与 TypeScript 类型
│       ├── coordinates.ts       # 世界 FLU → Three Y-up
│       ├── go2-model.ts         # URDF 网格加载、站姿与 12 关节驱动
│       ├── network.ts           # 指数退避重连、心跳、时钟偏移
│       ├── scene.ts             # Go2 / 方块、点云/网格/轨迹/标记图层
│       ├── sensor-scene.ts      # 视锥、深度反投影、雷达点云与 RGB 平面
│       ├── sensor-panel.ts      # 传感器开关与深度/RGB 卡片
│       ├── camera.ts            # 临界阻尼追尾与临时自由观察
│       ├── hud.ts               # 连接/帧率/延迟/位姿与控制面板
│       ├── style.css
│       └── core.test.ts         # 坐标一致性与弹簧稳定性测试
├── protocol/
│   ├── README.md                # v1 契约、时间戳、二进制扩展草案
│   └── examples/
│       ├── update.json          # 含所有图层的合法外部更新
│       ├── heartbeat.json
│       └── control.json
├── examples/
│   ├── requirements.txt
│   └── push_demo.py             # 独立算法模拟器
└── scripts/
    └── smoke_test.py            # 运行中后端的多客户端集成检查
```

## 外部算法接入

在仓库根目录执行：

```sh
python3 -m venv .venv
source .venv/bin/activate
pip install -r examples/requirements.txt
python examples/push_demo.py --hz 60
# 也可限时运行：python examples/push_demo.py --duration 10
```

示例通过 `ws://127.0.0.1:9001/ingest` 推送通用载具的位姿、状态和标记，可在 `?model=box` 下观察。第一次更新同时替换轨迹并清空旧环境。前端会显示 EXTERNAL FEED，Mock 自动关闭。退出 Python 后保留最新状态；在面板重新开启 Mock 可恢复演示。

最小输入：

```json
{
  "type": "update", "version": 1, "timestamp_ms": 1795680000000,
  "pose": { "position": [1, 2, 0.32], "orientation": [0, 0, 0, 1] }
}
```

示意 timestamp 在真实代码中应替换为当前 Unix 毫秒。世界和主体都使用右手 **FLU（X 前、Y 左、Z 上）**，单位为米和弧度，四元数顺序 **xyzw**，表示局部到世界旋转。上面的 Go2 位姿示例会显示默认站姿。需要实时驱动时可在同一条 update 中添加顶层 `joints`，依次是 **FL、FR、RL、RR**，每腿 **hip、thigh、calf**。详细字段、清空规则、点云/网格限制和示例见 [协议文档](protocol/README.md)。

## 配置与验证

后端环境变量：

| 变量 | 默认值 | 说明 |
|---|---|---|
| PREVIEW_BIND | 127.0.0.1:9001 | WebSocket 监听地址 |
| PREVIEW_HZ | 30 | 广播频率，1–60 Hz |
| PREVIEW_MOCK | 1 | 设为 0 则启动时关闭 Mock |
| PREVIEW_SENSOR_CONFIG | 内置五路配置 | 传感器配置文件的路径，运行时每秒检查修改 |
| PREVIEW_CHASE_DEMO | 0 | 设为 1 时发布随 Mock 载具运动的追尾参考 |

例如在 `backend/` 执行 `PREVIEW_HZ=20 PREVIEW_MOCK=0 cargo run`。前端默认通过 Vite 代理 `/stream` 连接本机后端；改后端端口时同步修改 `vite.config.ts` 代理。也可使用 `http://127.0.0.1:5173/?ws=ws://127.0.0.1:9001/stream` 指定完整地址。

```sh
# 在仓库根目录
cargo fmt --manifest-path backend/Cargo.toml --check
cargo test --manifest-path backend/Cargo.toml
cargo clippy --manifest-path backend/Cargo.toml --all-targets -- -D warnings
npm --prefix frontend test
npm --prefix frontend run build
# 后端运行中、Python 依赖已安装时（此检查会临时接管并最终恢复 Mock）
python scripts/smoke_test.py
```

`npm run build` 产物位于 `frontend/dist/`。本地检查构建产物可在 `frontend/` 使用 `npm run preview`，并在 URL 加上 `?ws=ws://127.0.0.1:9001/stream`。Vite 开发代理不属于部署产物；正式部署需配置反向代理 `/stream` → Rust，HTTPS 页面应使用 WSS。

## 接入真实传感器

1. **统一外参与时间。** 用 Go2 URDF 的 `base_link` 作为机身原点，标定每个光心或雷达原点相对机身的平移与旋转。配置写入主动变换 `T_base←sensorFLU`；如果工具产出的是 `T_base←optical`，在右侧复合 optical→FLU 的逆旋转。按采集时间从里程计或定位历史取对应的 `base_pose`，设备间先统一时钟。可以用已知位于机身左侧、右侧和后方的同一标靶校验符号和姿态。
2. **D435i。** 从 librealsense 或 ROS 读取当前流的内参和深度比例，校正畸变。需要同时查看彩色和深度时，把两者配准到同一个 rectified optical 平面，配置填写该平面的内参。深度原值乘设备深度比例得到米，再转为小端 u16 毫米，无效像素写 0；彩色按 RGB8 排列。前端会反投影并应用外参。
3. **L1 雷达。** 从 SDK 或 ROS 点云消息取 XYZ，核对驱动坐标轴后转换为雷达原点的局部 FLU。按实测安装角、视野与量程更新配置。运动时可先按点时间戳补偿到统一扫描时刻，再过滤无效点和体素降采样至最多 20,000 点。感知输出的障碍物可另行以世界坐标 `markers` 发送。
4. **三路 RGB。** 分别标定左、右、后相机的内参和机身外参，输出校正后的 RGB8。降采样时同步缩放焦距和主点，采用整数像素中心时 `c' = scale × (c + 0.5) - 0.5`。四路相机分别使用自己的 `sensor_id`，用预览和投影面检查朝向。
5. **接入数据。** 使用 `PREVIEW_SENSOR_CONFIG` 加载标定文件，可同时设 `PREVIEW_MOCK=0`。适配器连接 `/stream` 获取配置修订号，再向 `/ingest` 发送对应的 `sensor_frames`。Go2 的实时 `pose` 和 `joints` 仍可独立高频更新。预览建议从低分辨率和 5–10 Hz 开始，每个 update 最多 8 MiB，高分辨率多路画面可分批送入。 [推送示例和编码规则](protocol/README.md#传感器配置与数据帧)

当前是可信本机实验工具，未实现认证、TLS 或来源授权；多个外部输入按到达顺序覆盖。跨机器部署时在反向代理增加认证、来源限制和 WSS，再显式开放监听地址。
