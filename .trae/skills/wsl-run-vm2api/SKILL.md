---
name: wsl-run-vm2api
description: Run, restart, and verify vm2api locally in WSL Ubuntu, including web panel build, startup env and health checks. Use when asked to start vm2api or its panel on Windows/WSL or debug local startup. Do not use for production deployment or Docker/KVM slot operations.
---

# 在 WSL 中本地运行 vm2api

Windows 原生跑源码不可行，必须在 WSL（Ubuntu）里运行：

- `src/server.mjs` 用 `flock` 加控制面单实例锁，Windows 没有该命令。
- `bin/` 下的 helper（`kin-api-kernel` 等）是 Linux ELF。
- DrvFs（`/mnt/c`）不支持 unix socket（`listen ENOTSUP`），运行目录必须放 WSL 原生盘。

仓库路径以 `/mnt/c/wkf/vm2api` 为例，换路径时同步修改下述命令。

## 1. 一次性准备

Node 24（`node:sqlite` 需要 Node 22+）装到 `$HOME/opt/node`，已在则跳过：

```bash
bash .trae/skills/wsl-run-vm2api/scripts/setup-node.sh
```

管理台前端 `web/dist` 不随仓库提供，需要构建。用 pnpm 10 对齐 CI；本机 pnpm 12 会因 `package.json` 的 `pnpm.overrides` 与 lockfile 不匹配报 `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`：

```bash
npx -y pnpm@10 -C web build
```

构建不需要重启后端，静态文件按请求读取。

## 2. 启动

```bash
bash .trae/skills/wsl-run-vm2api/scripts/run.sh
```

脚本等价于：

```bash
export PATH="$HOME/opt/node/bin:$PATH"
export KIN_DATA_DIR="$HOME/.vm2api/data"
export KIN_API_KERNEL_SOCK="$HOME/.vm2api/run/api-kernel.sock"
export KIN_API_KERNEL_TOKEN="$HOME/.vm2api/run/api-kernel.token"
node --env-file=.env src/server.mjs
```

启动前确认 `.env`（从 `.env.example` 复制）：

| 变量 | 要求 |
|---|---|
| `VM2API_API_KEY` | 不能为空，否则启动即抛 `VM2API_API_KEY not set`；填随机 hex |
| `VM2API_ADMIN_PASSWORD` | 不能为空，默认 `123456` |
| `VM2API_DB_DRIVER` | 不配且无 PG 变量时走 SQLite（`<KIN_DATA_DIR>/kin.db`），本地无需额外数据库 |

`node --env-file` 只读取 `.env`，不继承系统环境变量，二者不要混用。

## 3. 验证

```bash
curl -s http://127.0.0.1:8787/health
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/cc
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8787/api/panel/login \
  -H 'content-type: application/json' -d '{"username":"admin","password":"123456"}'
```

期望：health 含 `"status":"ok"` 且 `api_kernel.socket` 为 `true`；`/cc` 返回 200；登录接口返回 200。

Windows 侧浏览器访问 `http://127.0.0.1:8787/cc#/login`（WSL2 默认转发 localhost）。

若 Windows 侧 `127.0.0.1:8787` 连不上、但 WSL 内 `curl` 返回 200，是 WSL localhost 转发失效（本机即便 `.wslconfig` 里 `localhostForwarding=true` 也没生效）：先 `wsl --shutdown` 再重新启动实例；或直接用 WSL 地址访问：

```powershell
wsl -d Ubuntu -- hostname -I   # 例如 172.28.145.227
# 浏览器打开 http://172.28.145.227:8787/cc#/login
```

## 4. 注意事项

- 服务启动会重写 `src/config/routing.json`（补默认字段、重排格式）。提交前还原：`git checkout -- src/config/routing.json`。
- 单实例限制：已在运行时新进程报 `vm2api_control_plane_already_running`。先确认旧实例：`ps -eo pid,etime,cmd | grep server.mjs`，确认是自己起的再停；不要杀别人的实例。
- 停止：前台 `Ctrl+C`；后台 `pkill -f 'src/server.mjs'`。
- 改端口用 `PORT`；`HOST=0.0.0.0` 只影响监听，对外地址由 `PUBLIC_HOST` / `PUBLIC_BASE_URL` 决定。
- 本地只有 Docker/KVM 槽位相关能力缺失时才报错；面板、协议入口、SQLite 均可正常使用。

## 5. 登录卡住 / 接口变慢

症状：`/health` 能通但耗时 1s 以上，`POST /api/panel/login` 一直不返回，`ps -o pcpu -p <pid>` 长期 40% 以上，`ss -ltnp` 里连接已建立但 Recv-Q 为 0。

原因：残留的旧实例（常见是手动起的、用了别的 node 版本或别的 `KIN_DATA_DIR`）在主线程空转，把事件循环占满。此时新进程会因单实例锁直接退出，看起来像"怎么都起不来"。

处理：

```bash
ps -eo pid,etime,cmd | grep 'src/server.mjs'   # 找到卡住的实例
kill -9 <pid>                                   # 该状态 SIGTERM 往往无效，需要 -9
cd /mnt/c/wkf/vm2api
setsid nohup bash .trae/skills/wsl-run-vm2api/scripts/run.sh > /tmp/vm2api.log 2>&1 < /dev/null &
```

正常实例的基线：health 约 5ms，登录约 40ms。排障时先看 `/tmp/vm2api.log`。

只用 `scripts/run.sh`（Node 24）；不要混用其它 node 版本（例如 `~/.local/node22`）手工起实例。
