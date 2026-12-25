# Kumo Drive

自托管的多账户私有网盘。Go 单个可执行文件，内含网页；Material Design 3 界面，支持简体中文、日本語、English。

## 角色

| | 管理员 | 读写用户 | 只读用户 |
|---|:---:|:---:|:---:|
| 查看、下载共享给自己的文件 | ✓ | ✓ | ✓ |
| 上传、整理、共享自己的文件 | ✓ | ✓ | |
| 管理用户、服务器设置、操作日志 | ✓ | | |

- 即使共享时给了编辑权限，只读用户也只能查看和下载。
- 管理员在界面和 API 中都看不到他人未共享的文件；删除用户时可选择把文件转移给自己。
- 传进共享文件夹的文件归文件夹所有者，占用其配额。
- 只有所有者能共享和创建公开链接，有编辑权限的人不能再转给别人。移除某人的访问权限时，对下级内容的单独共享也一并移除。

## 运行

```sh
docker compose up -d
docker compose logs kumo     # 首次启动时，日志里有安装码
```

打开 `http://localhost:8090`，用安装码创建管理员。`compose.yaml` 默认只监听本机；要在内网直接访问，把端口改为 `"8090:8090"`。

不用 Docker 时需要 Go 1.26 和 Node 22：

```sh
cd web && npm ci && npm run build      # 产物输出到 server/internal/webui/dist
cd ../server && CGO_ENABLED=0 go build -o kumo . && ./kumo
```

内存小的机器可在别处构建，只复制 `kumo` 这一个文件过来。

### 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `KUMO_ADDR` | `:8090` | 监听地址 |
| `KUMO_DATA_DIR` | `./data` | 文件、缩略图、SQLite 数据库 |
| `KUMO_DB_DRIVER` | `sqlite` | `sqlite`、`mysql`（8.0+）、`postgres` |
| `KUMO_DB_DSN` | | 例：`user:pass@tcp(host:3306)/kumo`，`host=… user=… password=… dbname=kumo` |
| `KUMO_ADMIN_USERNAME`、`KUMO_ADMIN_PASSWORD` | | 首次启动直接创建管理员，跳过安装码 |
| `KUMO_TRUSTED_PROXIES` | | 反向代理的 IP 或网段，逗号分隔。用了代理就必须设置，否则所有人共用一个登录失败次数上限，日志里也只有代理 IP |
| `KUMO_MAX_ITEMS_PER_USER` | `200000` | 每个用户的文件和文件夹总数上限，含回收站；`0` 为不限 |
| `GOMEMLIMIT` | | Go 的内存软上限，小内存机器建议设为 `512MiB`（`compose.yaml` 已设） |

站点名称、公告、主题色、注册、公开链接、配额等在“管理控制台 → 服务器设置”中修改。

公网使用请放在 HTTPS 反向代理之后，代理需传递 `X-Forwarded-Proto`，并放开请求体大小（分片为 8 MB）。

忘记管理员密码：`./kumo reset-password <用户名>`（Docker：`docker compose exec kumo /kumo reset-password <用户名>`）。

登录失败记录保留 90 天，其他操作日志不自动删除。

备份需要同时备份数据库和 `KUMO_DATA_DIR`。

## 开发

```sh
cd server && KUMO_ADMIN_USERNAME=admin KUMO_ADMIN_PASSWORD=password1 go run .
cd web && npm run dev        # 代理 /api 到 :8090
```

| 命令 | 作用 |
|---|---|
| `go test ./...` | 接口测试，默认 SQLite |
| `KUMO_TEST_DRIVER=mysql KUMO_TEST_DSN=… go test ./...` | 同一套测试跑其他数据库。**会清空该库** |
| `npm run check` | 翻译检查和类型检查，构建时也会执行 |
| `npm run e2e` | 用本机 Chrome 跑端到端测试，需先构建 `server/kumo` |

```
server/internal/drive     文件树、权限、上传、共享（与 HTTP 无关）
server/internal/httpapi   接口
server/internal/model     GORM 模型、数据库连接、服务器设置
web/src/i18n              多语言系统，见 docs/i18n.md
web/src/ui                MD3 组件
web/src/features          页面
```

只支持单进程部署：文件树的修改靠进程内的锁串行化，不要让多个实例共用一个数据库。
