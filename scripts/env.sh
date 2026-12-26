# 用法: source scripts/env.sh
# 工具链在默认位置（C:/Users/gzc/.cargo、C:/Users/gzc/.rustup，GNU 工具链，链接用 msys64 的 gcc）；
# 编译产物放 C 盘 SSD（C:/cargo-target/04-rust-pro-2），避开机械盘 F 盘的小文件 IO。
export PATH="/c/Users/gzc/.cargo/bin:/c/msys64/mingw64/bin:$PATH"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-C:/cargo-target/04-rust-pro-2}"
