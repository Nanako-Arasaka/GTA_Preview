//! Adapter boundary: convert source-specific messages to `protocol::Update`,
//! validate them, then apply to `SharedStore`. Keep device SDKs out of transport.
//! Planned modules: unitree (FLU + joint radians), depth (optical -> FLU),
//! lidar (extrinsics + downsampling). See protocol/README.md.
