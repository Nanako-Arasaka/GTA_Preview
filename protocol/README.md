# GTA Preview wire protocol v1

本文件是协议契约。Rust 实现位于 `backend/src/protocol.rs`，前端运行时校验与类型位于 `frontend/src/protocol.ts`。MVP 仅实现 UTF-8 JSON WebSocket 帧；HTTP/TCP、二进制和设备 SDK 是后续扩展点。

## 坐标与单位

- 世界：右手 FLU，+X 前、+Y 左、+Z 上，单位米。主体：同样 FLU，以主体中心为原点。
- 位姿 `position` 是主体原点在世界中的位置；`orientation=[x,y,z,w]` 是单位四元数，表示主动旋转 **主体局部 → 世界**。零姿态朝世界 +X；绕 +Z 正转 90° 后朝 +Y。
- 全局 `point_cloud`、网格、轨迹、marker 位姿和目标位置使用**世界坐标系**。box 的 `size=[局部X长度,局部Y长度,局部Z长度]`，网格三角形从正面看按逆时针排列。传感器帧有独立的局部坐标约定，见下文。
- 关节使用弧度，速度使用 m/s，颜色为 RGB `[0,1]`。Go2 的 `pose` 对应 URDF 的 `base_link`，平地默认站姿的机身原点约在 `Z=0.32 m`。如果推流原点在地面，先在适配器中把位姿转换到 `base_link`。
- Three.js 右手 Y-up：`p_render=B p_world=(x,z,-y)`，`B=Rx(-π/2)`，`det(B)=+1`，没有镜像。四元数通过 `q_render=B q_world B⁻¹`，对应 `[qx,qz,-qy,qw]`。box 渲染尺寸重排为 `[sx,sz,sy]`。转换集中于 `coordinates.ts`，输入端不应预先转换为 Three 坐标。

## 连接与消息

默认 `ws://127.0.0.1:9001`：

| 端点 | 客户端发送 | 服务端发送 |
|---|---|---|
| `/ingest` | update、chase_frame、heartbeat | 每条写入的 ack/error、heartbeat |
| `/stream` | heartbeat、control | 默认 30 Hz snapshot、新的 sensor_frame 与 chase_frame、ack/error、heartbeat |

每条 update 是**部分状态替换**。几何图层缺失或为 null 时保持缓存，传入字段整体替换对应图层。`markers:[]` / `path:[]` 清空图层，点云传 `{"points":[],"colors":[]}`，网格传 `{"vertices":[],"indices":[]}`。标记 ID 是来源标识，一次更新替换整组标记。

完整外部更新示例见 [examples/update.json](examples/update.json)。`type/version/timestamp_ms` 必须提供，其他字段可省略。所有 update 使用 v1。姿态必须有限且四元数模长平方与 1 的差小于 0.02；接收端拒绝超限输入。

| 字段 | 格式 / 限制 |
|---|---|
| pose | position: 3 floats；orientation: 4 floats xyzw |
| status | speed_mps、battery_percent (0..100)、mode (≤128 UTF-8 bytes)。旧版通用字段 `status.joints` 可省略（≤256 个由适配器定义顺序的弧度值） |
| joints | 可选，恰好 12 个有限的 Go2 关节弧度值，顺序见下表 |
| point_cloud | points: ≤50,000 个 vec3；colors: 等长 RGB 数组或 `[]` 使用默认色 |
| mesh | vertices: ≤50,000 个 vec3；indices: ≤300,000 个顶点索引，长度为 3 的倍数且必须在范围内 |
| path | ≤10,000 个世界坐标 vec3 |
| markers | ≤256 个 box/target；box: id、pose、正数 size、color；target: id、position、正数 radius (≤1000m)、color |
| sensor_frames | 可选，按配置修订号和传感器 ID 更新的采集帧，见下文 |

单条消息 ≤8 MiB，坐标绝对值 ≤1,000,000m。未知消息/字段、错误版本、无效索引和非有限数值返回 error。服务端使用内存缓存。本地采集与视频回放由 `python -m chase` 提供。

| 腿 | 数组下标 | URDF 关节名 |
|---|---|---|
| 左前 FL | 0–2 | `FL_hip_joint`、`FL_thigh_joint`、`FL_calf_joint` |
| 右前 FR | 3–5 | `FR_hip_joint`、`FR_thigh_joint`、`FR_calf_joint` |
| 左后 RL | 6–8 | `RL_hip_joint`、`RL_thigh_joint`、`RL_calf_joint` |
| 右后 RR | 9–11 | `RR_hip_joint`、`RR_thigh_joint`、`RR_calf_joint` |

每个值直接对应 URDF 关节的轴与正方向。关节帧可以独立发送，也可以与位姿同帧发送。发送新位姿时，省略 `joints` 或传 `null` 会恢复每条腿 `[0,0.8,-1.6]` 的默认站姿。来源切换时也采用同一规则。其余同源更新（如仅更新点云）保留当前关节状态。`status.joints` 继续供通用载具使用，Go2 读取顶层 `joints`。从其他顺序读取关节时，推流端需先按表重排。

接收成功：`{"type":"ack","seq":42}`。错误：`{"type":"error","message":"..."}`。首次合法外部 update 自动关闭 Mock；断开后保留最新状态，HUD 标示停更。重新启用 Mock 用 `/stream` 发送 [control.json](examples/control.json)。Mock 开关只控制内置源；仍连接的外部推送可再次接管。MVP 多个外部写入者按到达顺序覆盖缓存，不做时间戳排序或源仲裁；建议一个实验只启动一个 producer。

空传感器配置的 snapshot 示例：

```json
{
  "type": "snapshot", "version": 1, "seq": 42,
  "sent_at_ms": 1795680000100,
  "received_at_ms": 1795680000090,
  "source_timestamp_ms": 1795680000085,
  "source": "external", "mock_enabled": false,
  "sensors": {"revision": 1, "epoch": 42, "slots": []},
  "revisions": {"point_cloud": 40, "mesh": 0, "path": 38, "markers": 42},
  "state": {
    "pose": {"position": [1,2,0.32], "orientation": [0,0,0,1]},
    "status": {"speed_mps": 1.2, "battery_percent": 90, "mode": "external", "joints": []},
    "joints": [0,0.8,-1.6,0,0.8,-1.6,0,0.8,-1.6,0,0.8,-1.6],
    "point_cloud": {"points": [], "colors": []},
    "mesh": {"vertices": [], "indices": []}, "path": [], "markers": []
  }
}
```

`seq` 在后端应用 update 或接受新传感器配置时递增。广播频率独立于输入频率，静态快照可重复 seq。`revisions` 标识图层上次变更序号，前端只在修订变化时重建 GPU 缓冲。新客户端和重连客户端先收到完整状态。默认站姿的快照省略 `state.joints`。后端重启会重置计数，前端每次连接成功清空修订与序号缓存。

时间戳是 Unix 毫秒。心跳发送 [heartbeat.json](examples/heartbeat.json)，回复 `{"type":"heartbeat","client_time_ms":...,"server_time_ms":...}`。浏览器每 2 秒测 RTT，估计服务端时钟偏移，超过 10 秒未收到任何消息就重连。HUD 的“传输延迟 ≈”表示当前时刻减去最近 snapshot 的发送时刻（包含刷新间隔，依赖近似时钟同步）；不是传感器到显示的精确延迟。停更由 `received_at_ms` 判断；异机源时间需要 NTP/PTP 才能用于端到端测量。

## 传感器配置与数据帧

`snapshot.sensors` 包含 `revision`、`epoch` 和 `slots`。较早版本的快照可以省略整个字段。配置文件是最多 8 个槽位的 JSON 数组，默认包含前向 D435i、前向 L1 以及左、右、后三台 RGB 相机。 [默认配置](examples/sensors.json)

| 槽位字段 | 含义 |
|---|---|
| `sensor_id` | 唯一标识，1–64 个 ASCII 字母、数字、下划线或连字符 |
| `extrinsics` | `{position, orientation}`，主动变换 **sensor FLU → base_link FLU**，单位米，四元数 xyzw |
| `model.type` | `rgbd`、`rgb` 或 `lidar` |
| 相机 `model.intrinsics` | 校正后针孔模型 `width,height,fx,fy,cx,cy`，像素中心使用整数坐标，最大 640×480 |
| 雷达 `model.azimuth_deg` / `elevation_deg` | 两个角度端点，方位以 +X 为零、朝 +Y 为正，仰角向上为正 |
| `model.near_m` / `far_m` | 量程，`0.01 ≤ near < far ≤ 60` 米。相机沿光轴，雷达沿射线 |

相机 optical 使用 +X 右、+Y 下、+Z 前。以整数像素 `(u,v)` 和米制深度 `d` 得到 `p_O=((u-cx)d/fx,(v-cy)d/fy,d)`，再转为传感器 FLU `p_S=(z_O,-x_O,-y_O)`。雷达帧的点直接使用雷达局部 FLU。渲染时依次应用 `p_world = T_world←base(capture) · T_base←sensor · p_S` 和 `B(x,y,z)=(x,z,-y)`。采集点云和 RGB 投影面使用采集时刻的姿态，挂载点和视锥使用实时主体姿态。RGB 投影面显示校准方向上的平面预览，定位障碍物使用深度或雷达点。

`/ingest` 示例，演示单独发送一帧 L1 局部点云：

```json
{
  "type": "update", "version": 1, "timestamp_ms": 1795680000000,
  "sensor_frames": {
    "config_revision": 1,
    "frames": [{
      "sensor_id": "lidar_front_l1", "timestamp_ms": 1795680000000,
      "base_pose": { "position": [8, 0, 0.32], "orientation": [0, 0, 0, 1] },
      "data": { "kind": "lidar", "points": [[1, 0, 0], [2, 1, 0]] }
    }]
  }
}
```

| `data.kind` | 内容 |
|---|---|
| `rgb` | `rgb8_b64`，标准 Base64，行优先从左上角开始，每像素 R、G、B 三字节 |
| `rgbd` | `depth_u16le_b64`，同样的像素顺序，每像素为小端无符号 16 位轴向毫米，0 表示无效；可选同尺寸且已经对齐的 `rgb8_b64` |
| `lidar` | `points`，最多 20,000 个有限的局部 FLU 米制三元组 |

批次内每个 ID 最多一帧，`config_revision` 取当前 `snapshot.sensors.revision`。服务端整批校验类型、图像字节数、ID 和采集位姿。省略 `sensor_frames` 保留同源帧，空 `frames` 清空帧缓存。配置更新、清空或来源切换都会递增 `epoch`，客户端据此丢弃旧帧。传感器帧可独立于实时 `pose` 推送，`frame.timestamp_ms` 和 `base_pose` 始终对应实际采集时刻。

`/stream` 先发对应的 snapshot，再将各槽位最新的新帧分别发为 `{"type":"sensor_frame","version":1,"seq":42,"epoch":17,"frame":{...}}`。新连接也会收到当前缓存帧。`seq` 是接受该帧时的后端序号，多个槽位可共享同一个序号。前端用 `epoch` 绑定配置和数据，并按 ID 和序号应用更新。旧客户端可以跳过 `sensor_frame` 消息。

## 追尾视频帧

`/ingest` 接收单张 JPEG。成功回复 `{"type":"ack","chase_seq":42}`。JPEG 限 1280×720、解码前最多 512 KiB，必须有完整结束标记，声明尺寸要与 JPEG 头一致。`provider` 使用 1–64 个 ASCII 字母、数字、点、下划线或短横线。下例的 `jpeg_b64` 是图片占位。

```json
{
  "type": "chase_frame", "version": 1,
  "frame": {
    "source": "model", "provider": "example-provider",
    "width": 832, "height": 480, "jpeg_b64": "<standard Base64 JPEG>",
    "sensor_epoch": 17, "capture_timestamp_ms": 1795680000085
  }
}
```

|来源|时间字段|含义|
|---|---|---|
| `model` | 必须提供 `sensor_epoch` 与正整数 `capture_timestamp_ms` | 锚定到本次推理用的最新源图像。批输出发布时仍保持采集顺序。旧纪元和重复或倒序的模型帧返回 error。 |
| `replay` | 两个字段都省略 | 本地文件的一帧。播放速度跟随生产端。 |
| `simulation` | 服务器提供纪元与时间 | 内置模拟追尾。`/ingest` 拒绝此值。 |

`/stream` 在 snapshot 后发送 `{"type":"chase_frame","version":1,"seq":42,"received_at_ms":1795680000090,"frame":{...}}`。其中 `seq` 是追尾视频的独立序号。`received_at_ms` 是服务器接收该图像的时刻。传感器纪元切换会清除与该纪元关联的追尾图像。

追尾写入独立于姿态和传感器写入，可与 Mock 同时运行。服务端只发布最新追尾帧，每个连接对该序号最多发送一次。视频停更时前端标出停更状态并保留最后画面。同一个预览会话使用一个活动的视频发布端。

### 推理进程接口

`python -m chase live` 启动指定的本地程序，通过 stdin 写一行 JSON，再从 stdout 读一行 JSON。程序跨请求驻留。以 `session` 和 `sensor_epoch` 判断何时重置模型历史。stdout 专用于回复，日志写 stderr。

| 请求字段 | 含义 |
|---|---|
| `version` / `request_id` | 版本为 1，回复原样返回请求 ID。 |
| `session` / `sensor_epoch` / `scene_source` | 连接、传感器纪元和机器人数据来源。 |
| `capture_timestamp_ms` | 最新可用图像的 Unix 毫秒，用作推理锚点。 |
| `target` | `position_flu_m`、`look_at_flu_m` 均相对 `base_link`，`horizontal_fov_deg` 是目标水平视场。 |
| `cameras[]` | 每路包含 `sensor_id`、`intrinsics`、`extrinsics`、`frames[]`。历史从旧到新。帧字段为 `timestamp_ms`、`age_ms`、`base_pose`、`rgb8_b64`。 |
| `missing_camera_ids` | 需要的相机里当前没有及时 RGB 帧的 ID。 |

回复为 `{"request_id":1,"frame":{"width":832,"height":480,"jpeg_b64":"<standard Base64 JPEG>"}}`，或用 `"frame":null` 暂停输出。模型可以在内部生成分段视频，当前接口每个采集锚点发布一张 JPEG。适配器补齐实时标记和原始时戳。当前接口以 RGB 为模型输入，RGB-D 中自带的 RGB 可用。程序超时或返回不可解析的回复时适配器退出并报告错误，已到期的推理帧会被丢弃。

## 节流与背压

Mock 以 120 Hz 更新姿态和关节，传感器目标采样为 8 Hz。发布器默认每秒 30 次读取最新状态，每个传感器帧只序列化一次，单个连接只接收每个槽位的新帧。所有连接订阅同一个 `watch` 最新值，慢消费者跳过中间帧，每组发布最多等待 2 秒。外部 producer 应持续读取 ack/error（示例每条等待 ack），避免接收缓冲积压。

MVP 完整快照包含缓存几何，点云大时仍会产生较高带宽；revisions 只减少前端 GPU 重建，不减少 JSON 传输/校验成本。正式雷达流建议先降采样、限制频率，再增加分层增量协议、二进制缓冲和压缩。

## 二进制扩展草案（未实现）

预留 v2 点云帧，不能直接发给当前服务；当前服务会明确返回 error。以下仅用于设计联调：

| 偏移 | 类型（小端） | 含义 |
|---|---|---|
| 0 | 4 bytes | ASCII `GTP2` |
| 4 | u16 | 类型 1 = XYZ float32 点云 |
| 6 | u16 | flags，当前设 0 |
| 8 | u64 | source timestamp_ms |
| 16 | u32 | point_count |
| 20 | float32[N*3] | FLU 世界坐标 x,y,z |

单点 `(1,2,3)`、timestamp=0 的示意十六进制帧：

```text
47 54 50 32 01 00 00 00 00 00 00 00 00 00 00 00
01 00 00 00 00 00 80 3f 00 00 00 40 00 00 40 40
```

实施前还需确定图层 ID、seq、坐标系/外参标识、颜色编码、协商与兼容策略，不能仅靠此草案替代 v1。
