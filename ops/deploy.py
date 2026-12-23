# VoxGleam Link / Linux + BT / 0.2.2
# Runtime secrets live in .vox and are never packed into the static site.
import argparse
import errno
import fcntl
import http.client
import ipaddress
import json
import os
import re
import secrets
import shutil
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path
from contextlib import closing

BASE = Path(__file__).resolve().parent.parent
STATE = BASE / ".vox"
PUBLIC = ("index.html", "style.css", "logo.svg", "rtc.js", "app.js", "pcm.js")
NGINX = Path("/www/server/nginx/sbin/nginx")
BT = Path("/www/server/panel/vhost/nginx")
DC = ["docker", "compose", "-p", "voxgleam-auto", "-f", str(STATE / "compose.json")]


def fail(message):
    raise SystemExit("✗ " + message)


def log(message):
    print(message, flush=True)


def capture(cmd):
    try:
        return subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=8).decode(
            errors="replace"
        )
    except (OSError, subprocess.SubprocessError):
        return ""


def run(*cmd):
    subprocess.run(list(cmd), check=True)


def valid_ip(value, public=False):
    try:
        a = ipaddress.IPv4Address(value)
    except (ValueError, TypeError):
        return False
    return not (
        a.is_loopback or a.is_unspecified or a.is_link_local or a.is_multicast or a.is_reserved
    ) and (not public or a.is_global)


def metadata(field):
    # Only these two Tencent Cloud IPv4 fields, no redirect or outbound IP lookup.
    assert field in ("local-ipv4", "public-ipv4")
    try:
        with closing(http.client.HTTPConnection("metadata.tencentyun.com", 80, timeout=1.6)) as c:
            c.request("GET", "/meta-data/" + field)
            r = c.getresponse()
            if r.status == 200:
                ip = r.read(80).decode("ascii").strip()
                if valid_ip(ip):
                    return ip
    except (OSError, UnicodeError, http.client.HTTPException):
        pass
    return ""


def route_ip():
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("223.5.5.5", 53))  # kernel route lookup only, no data sent
            return s.getsockname()[0]
    except OSError:
        return ""


def local_addr(ip):
    if not valid_ip(ip):
        return False
    lines = capture(["ip", "-4", "-o", "addr", "show"])
    if lines and not re.search(r"\binet\s+" + re.escape(ip) + r"/", lines):
        return False
    try:
        with socket.socket() as s:
            s.bind((ip, 0))
        return True
    except OSError:
        return False


def discover(public, lan):
    md_lan = metadata("local-ipv4") if not lan or not local_addr(lan) else ""
    active = next((i for i in (lan, md_lan, route_ip()) if local_addr(i)), None)
    if not active:
        fail("找不到可绑定的主网卡 IPv4，请用 ip -4 addr 查看，再传 --lan 内网IP。")
    if lan and lan != active:
        log("指定地址不属于本机，已自动改为主网卡 " + active)
    if not public:
        public = metadata("public-ipv4")
    if not valid_ip(public, True) and valid_ip(active, True):
        public = active
    if not valid_ip(public, True):
        if sys.stdin.isatty():
            public = input("无法自动获取腾讯云公网 IPv4，请输入一次 > ").strip()
        if not valid_ip(public, True):
            fail("请在原命令后追加 --ip 公网IPv4。")
    return public, active


def clean_domain(value):
    host = re.sub(r"^https://", "", value.strip().lower()).rstrip("/")
    if not re.fullmatch(
        r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", host
    ):
        fail("EdgeOne 参数只填英文域名，例如 audio.example.com。仅 IP 测试无需 --domain。")
    return host


def is_busy(port, addr="0.0.0.0", proto=socket.SOCK_STREAM):
    try:
        with socket.socket(socket.AF_INET, proto) as s:
            s.bind((addr, port))
        return False
    except OSError as e:
        if e.errno == errno.EADDRINUSE:
            return True
        fail("无法绑定 %s:%s，%s" % (addr, port, e))


def check_ports(lan):
    for port, addr, proto in [
        (8787, "0.0.0.0", socket.SOCK_STREAM),
        (3478, lan, socket.SOCK_STREAM),
        (3478, lan, socket.SOCK_DGRAM),
    ]:
        if is_busy(port, addr, proto):
            fail(
                "%s %s 已占用，未停止现有服务。请检查 ss -lntup。"
                % (port, "UDP" if proto == socket.SOCK_DGRAM else "TCP")
            )


def atomic(path, data, mode=0o600):
    # Only used for this installer's state.
    fd, name = tempfile.mkstemp(dir=str(path.parent))
    try:
        with os.fdopen(fd, "w") as f:
            f.write(data)
        os.chmod(name, mode)
        os.replace(name, str(path))
    finally:
        if os.path.exists(name):
            os.unlink(name)


def web_directory(root):
    # Do not allow symlinks below a website root to redirect a privileged write.
    root = Path(root)
    if (
        not root.is_absolute()
        or not root.is_dir()
        or root.resolve() != root
        or len(root.parts) < 3
        or not re.fullmatch(r"/[a-zA-Z0-9_.\-/]+", str(root))
    ):
        raise ValueError("不适用的站点目录")
    if os.geteuid() == 0 and (root.stat().st_uid != 0 or root.stat().st_mode & 0o022):
        raise ValueError("不以 root 身份向其他用户拥有的网站目录写入")
    here = root
    for name in [".well-known", "acme-challenge"]:
        here = here / name
        if here.is_symlink():
            raise ValueError("验证目录含符号链接")
        if not here.exists():
            here.mkdir()
            here.chmod(0o755)
        if not here.is_dir() or (
            os.geteuid() == 0 and (here.stat().st_uid != 0 or here.stat().st_mode & 0o022)
        ):
            raise ValueError("验证目录权限不适合共享")
    return here


def probe(webroot, ip, lan, port=80):
    # A single random probe; never overwrite or remove an existing website file.
    token = "vg-" + secrets.token_hex(16)
    try:
        dest = web_directory(webroot) / token
    except (ValueError, KeyError, OSError):
        return False
    try:
        with dest.open("x") as f:
            f.write(token)
            os.fchmod(f.fileno(), 0o644)
    except OSError:
        return False
    try:
        for address in (lan, "127.0.0.1"):
            try:
                with closing(http.client.HTTPConnection(address, port, timeout=2)) as c:
                    c.request("GET", "/.well-known/acme-challenge/" + token, headers={"Host": ip})
                    r = c.getresponse()
                    if r.status == 200 and r.read(128) == token.encode():
                        return True
            except (OSError, http.client.HTTPException):
                pass
        return False
    finally:
        try:
            dest.unlink()
        except FileNotFoundError:
            pass


def resolve_http(ip, lan, requested):
    if requested:
        root = str(Path(requested).resolve())
        if probe(root, ip, lan):
            return root
        fail(
            "指定目录无法响应公网 IP 的 HTTP 验证请求或权限不安全。请检查 80 端口，勿关闭已有网站。"
        )
    if not is_busy(80):
        return ""
    log("检测到 80 端口已有服务，正在检查宝塔默认站点…")
    dedicated = "/www/wwwroot/voxgleam-acme"
    for root in [
        dedicated,
        "/www/server/nginx/html",
        "/www/wwwroot/default",
        "/usr/share/nginx/html",
        "/var/www/html",
    ]:
        if probe(root, ip, lan):
            return root
    if not NGINX.is_file() or not BT.is_dir():
        fail("80 已占用，未找到标准宝塔 Nginx。请追加 --webroot 可通过公网IP访问的静态站点目录。")
    conf = BT / "voxgleam-acme-ip.conf"
    vhosts = capture([str(NGINX), "-T"])
    if (
        not vhosts
        or conf.exists()
        or re.search(
            r"(?m)^\s*server_name\s+[^;]*?(?<![0-9.])" + re.escape(ip) + r"(?=[;\s])", vhosts
        )
    ):
        fail("检测到 IP 站点或 Nginx 配置冲突，未改配置。请确认对应站点的 --webroot。")
    log("现有默认站点无法验证。可添加宝塔独立 IP 站点，使用 Nginx 平滑重载。")
    log(
        "将接管 http://"
        + ip
        + " 的 80 端口访问，仅响应证书验证，其他 IP 路径将返回 404。域名站点配置不变。"
    )
    if (
        not sys.stdin.isatty()
        or input("确认该 IP 没有承载其他 HTTP 业务并同意新增站点？输入 yes 继续 > ")
        .strip()
        .lower()
        != "yes"
    ):
        fail("未新增站点。若已有可用根目录，使用 --webroot 目录。")
    target = Path(dedicated)
    if target.exists() and (target.is_symlink() or any(target.iterdir())):
        fail("证书专用目录已存在且不为空，未覆盖。")
    if not target.exists():
        target.mkdir()
        target.chmod(0o755)
    web_directory(target)
    body = """# VoxGleam ACME IP only
server {
    listen 80;
    server_name %s;
    location ^~ /.well-known/acme-challenge/ {
        root %s;
        default_type text/plain;
        try_files $uri =404;
    }
    location / { return 404; }
}
""" % (ip, dedicated)
    with conf.open("x") as f:
        f.write(body)
    try:
        run(str(NGINX), "-t")
        run(str(NGINX), "-s", "reload")
        for _ in range(8):
            time.sleep(0.4)
            if probe(dedicated, ip, lan):
                return dedicated
        fail("验证未命中新增站点，已尝试回退。")
    except BaseException:
        if conf.read_text() == body:
            conf.unlink()
            if subprocess.call([str(NGINX), "-t"]) == 0:
                subprocess.call([str(NGINX), "-s", "reload"])
        raise


def make_static(ip):
    dest = STATE / "edgeone.zip"
    with zipfile.ZipFile(str(dest) + ".new", "w", zipfile.ZIP_DEFLATED) as z:
        for name in PUBLIC:
            z.write(str(BASE / "public" / name), name)
        z.writestr("config.js", "window.VOX_SIGNAL = 'wss://%s:8787/signal';\n" % ip)
    os.replace(str(dest) + ".new", str(dest))


def compose(root):
    common = {
        "restart": "unless-stopped",
        "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"],
        "user": "1000:1000",
    }
    signal = dict(
        common,
        image="node:24-alpine",
        init=True,
        working_dir="/app",
        command=["node", "server.mjs"],
        env_file=["./link.env"],
        network_mode="host",
        volumes=["./app:/app:ro", "./tls:/certs:ro"],
        read_only=True,
    )
    turn = dict(
        common,
        cap_add=["NET_BIND_SERVICE"],
        image="coturn/coturn:latest",
        network_mode="host",
        command=[
            "-c",
            "/etc/coturn/turnserver.conf",
            "--log-file=stdout",
            "--pidfile=/tmp/turn.pid",
            "--simple-log",
        ],
        volumes=["./turn.conf:/etc/coturn/turnserver.conf:ro"],
    )
    renew = {
        "image": "certbot/certbot:latest",
        "restart": "unless-stopped",
        "volumes": ["./letsencrypt:/etc/letsencrypt", "./tls:/out", "../ops:/ops:ro"],
        "entrypoint": ["/bin/sh", "/ops/renew.sh"],
    }
    if root:
        # Give the ACME client access only to the validation subdirectory.
        renew["volumes"].append(
            root + "/.well-known/acme-challenge:/webroot/.well-known/acme-challenge"
        )
    # Avoid Compose bridge creation even for the single-use certificate jobs.
    renew.update(
        network_mode="host", cap_drop=["NET_RAW"], security_opt=["no-new-privileges:true"]
    )
    return {"services": {"signal": signal, "turn": turn, "renew": renew}}


def prepare(ip, lan, domain, root):
    STATE.mkdir(mode=0o700, exist_ok=True)
    STATE.chmod(0o700)
    for d in ["tls", "letsencrypt"]:
        (STATE / d).mkdir(mode=0o700, exist_ok=True)
    (STATE / "tls").chmod(0o755)
    path = STATE / "keys.json"
    if not path.exists():
        atomic(
            path, json.dumps({"room": secrets.token_urlsafe(24), "turn": secrets.token_hex(32)})
        )
    k = json.loads(path.read_text())
    origin = "https://" + ip + ":8787" + (",https://" + domain if domain else "")
    env = """BIND=0.0.0.0
PORT=8787
TLS_CERT=/certs/fullchain.pem
TLS_KEY=/certs/privkey.pem
ALLOWED_ORIGINS={origin}
CREATE_KEY={room}
STUN_URLS=stun:{ip}:3478
TURN_URLS=turn:{ip}:3478?transport=udp,turn:{ip}:3478?transport=tcp
TURN_SECRET={turn}
""".format(ip=ip, origin=origin, **k)
    atomic(STATE / "link.env", env)
    turn = (BASE / "ops/turn.template").read_text()
    if ip == lan:
        turn = turn.replace("external-ip=PUBLIC_IPV4/PRIVATE_IPV4\n", "")
    turn = (
        turn.replace("PUBLIC_IPV4", ip)
        .replace("PRIVATE_IPV4", lan)
        .replace("REPLACE_WITH_RANDOM_SECRET", k["turn"])
    )
    if not (STATE / "turn.conf").exists() or (STATE / "turn.conf").read_text() != turn:
        atomic(STATE / "turn.conf", turn, 0o400)
    if os.geteuid() == 0:
        os.chown(str(STATE / "turn.conf"), 1000, 1000)
    # Bind only application files. Never expose the checkout or deployment state in /app.
    folder = STATE / "app"
    folder.mkdir(exist_ok=True)
    (folder / "public").mkdir(exist_ok=True)
    folder.chmod(0o755)
    (folder / "public").chmod(0o755)
    for rel in ["package.json", "package-lock.json", "server.mjs"] + [
        "public/" + n for n in PUBLIC
    ]:
        atomic(folder / rel, (BASE / rel).read_text(), 0o644)
    atomic(folder / "public/config.js", "window.VOX_SIGNAL = '';\n", 0o644)
    atomic(STATE / "compose.json", json.dumps(compose(root), indent=2))
    make_static(ip)
    atomic(STATE / "state.json", json.dumps(dict(ip=ip, lan=lan, domain=domain, root=root)))


def install_dependencies():
    # Run npm as a non-root user in a disposable image, with only manifests mounted.
    app = STATE / "app"
    with tempfile.TemporaryDirectory(dir=str(STATE)) as temp:
        staging = Path(temp)
        for name in ("package.json", "package-lock.json"):
            shutil.copyfile(str(app / name), str(staging / name))
            (staging / name).chmod(0o644)
        os.chown(temp, 1000, 1000)
        run(
            "docker",
            "run",
            "--rm",
            "--network",
            "host",
            "--user",
            "1000:1000",
            "--security-opt",
            "no-new-privileges:true",
            "--cap-drop",
            "ALL",
            "-v",
            temp + ":/work",
            "-w",
            "/work",
            "-e",
            "HOME=/tmp",
            "node:24-alpine",
            "npm",
            "ci",
            "--omit=dev",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
        )
        if not (staging / "node_modules/ws/package.json").is_file():
            fail("ws 安装失败")
        old = app / "node_modules"
        if old.exists():
            os.rename(str(old), str(staging / "previous"))
        try:
            os.rename(str(staging / "node_modules"), str(old))
        except BaseException:
            if (staging / "previous").exists():
                os.rename(str(staging / "previous"), str(old))
            raise


def local_check(ip, port=8787, ctx=None):
    ctx = ctx or ssl.create_default_context()
    for path in ("/health", "/"):
        with (
            socket.create_connection(("127.0.0.1", port), 3) as tcp,
            ctx.wrap_socket(tcp, server_hostname=ip) as tls,
        ):
            tls.sendall(
                (
                    "GET " + path + " HTTP/1.1\r\nHost: " + ip + "\r\nConnection: close\r\n\r\n"
                ).encode()
            )
            if b" 200 " not in tls.recv(1024):
                raise OSError("HTTPS " + path + " 无法访问")


def stun_check(lan, port=3478):
    # STUN Binding request only to our own local listener.
    req = struct.pack("!HHI", 1, 0, 0x2112A442) + os.urandom(12)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.settimeout(1.5)
        s.connect((lan, port))
        s.send(req)
        reply = s.recv(2048)
        if reply[:2] != b"\x01\x01" or reply[4:20] != req[4:20]:
            raise OSError("STUN 响应无效")


def status(config):
    ip = config["ip"]
    run(*DC, "ps")
    for i in range(12):
        try:
            local_check(ip)
            break
        except OSError as e:
            if i == 11:
                fail("HTTPS 检查失败：%s。执行 bash deploy.sh logs 诊断。" % e)
            time.sleep(1)
    log("✓ 本机 HTTPS 页面和证书校验通过，请从外网打开 https://" + ip + ":8787/")
    for i in range(4):
        try:
            stun_check(config["lan"])
            log("✓ 本机 STUN 已响应。跨网中继和音频延迟需两端实测。")
            break
        except OSError:
            if i == 3:
                log("⚠ 本机 STUN 尚未响应，网页可用但跨网可能失败。执行 bash deploy.sh logs。")
            else:
                time.sleep(1)
    log("建房口令只在本机查看：bash deploy.sh key")
    if config["domain"]:
        log("EdgeOne 仅上传 " + str(STATE / "edgeone.zip") + "，域名 " + config["domain"])


def main():
    parser = argparse.ArgumentParser(
        prog="deploy.sh", description="VoxGleam Link 一键部署到宝塔 Linux 服务器"
    )
    parser.add_argument(
        "action",
        choices=["install", "status", "key", "logs", "check"],
        default="install",
        nargs="?",
    )
    parser.add_argument("--ip", help="自动识别失败时指定公网 IPv4")
    parser.add_argument("--lan", help="多网卡时指定本机 IPv4")
    parser.add_argument("--domain", help="可选，添加 EdgeOne 前端域名")
    parser.add_argument("--webroot", help="指定能通过公网 IP 访问的 HTTP 站点目录")
    args = parser.parse_args()
    if os.geteuid() != 0:
        fail("请使用 root 运行：sudo bash deploy.sh")
    os.umask(0o077)
    if STATE.is_symlink() or (
        STATE.exists() and (STATE.stat().st_uid != 0 or STATE.stat().st_mode & 0o077)
    ):
        fail(".vox 目录应由 root 独占且不能是符号链接。")
    for f in [
        "public/index.html",
        "package-lock.json",
        "server.mjs",
        "ops/turn.template",
        "ops/export.sh",
        "ops/renew.sh",
    ]:
        if not (BASE / f).is_file():
            fail("缺少应用文件，请检查 VoxGleam-Link 仓库是否完整。")
    lock = os.open(str(BASE), os.O_RDONLY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        fail("已有另一个部署进程。")
    statefile = STATE / "state.json"
    prev = json.loads(statefile.read_text()) if statefile.exists() else {}
    if args.action == "key":
        if not prev:
            fail("请先安装。")
        if not sys.stdout.isatty():
            fail("为防止口令写入日志，请在终端直接执行。")
        log(json.loads((STATE / "keys.json").read_text())["room"])
        return
    if not shutil.which("docker"):
        fail("请先从宝塔 Docker 菜单安装 Docker。")
    run("docker", "compose", "version")
    run("docker", "info", "--format", "Docker {{.ServerVersion}}")
    if args.action in ("status", "logs"):
        if not prev:
            fail("尚未部署。")
        if args.action == "status":
            status(prev)
        else:
            run(*DC, "logs", "--tail", "40", "signal", "turn", "renew")
        return
    ip, lan = discover(args.ip or prev.get("ip", ""), args.lan or prev.get("lan", ""))
    domain = clean_domain(args.domain) if args.domain else prev.get("domain", "")
    log(
        "识别结果：公网 "
        + ip
        + "，本机网卡 "
        + lan
        + "，网页 "
        + ("IP + " + domain if domain else "HTTPS IP 内测")
    )
    if prev and (prev["ip"] != ip or prev["lan"] != lan):
        fail("检测到地址变化。为保留已签发的证书，没有覆盖旧部署。")
    if args.action == "check":
        if not prev:
            check_ports(lan)
        log("TCP 80 " + ("已占用，部署时将检查验证路径。" if is_busy(80) else "空闲。"))
        return
    if not prev:
        check_ports(lan)
        root = resolve_http(ip, lan, args.webroot)
    else:
        root = prev["root"]
        if args.webroot and str(Path(args.webroot).resolve()) != root:
            if (STATE / "letsencrypt/renewal/voxgleam.conf").exists():
                fail("已有证书续签配置，不能直接切换根目录。")
            root = resolve_http(ip, lan, args.webroot)
        elif root and not probe(root, ip, lan):
            fail("原证书验证路径已不可用，请检查 " + root)
    log("证书验证：" + (root if root else "使用独立 80 端口"))
    prepare(ip, lan, domain, root)
    run(*DC, "config", "-q")
    nets = subprocess.check_output(DC + ["config", "--networks"]).decode().strip()
    if nets:
        fail("仍检测到 Compose 网络，已在建网前停止。请核对当前脚本版本。")
    log("✓ 主机网络模式，未声明 Docker 桥接网络。保留宝塔和系统防火墙设置。")
    run(*DC, "pull", "--policy", "missing")
    install_dependencies()
    live = STATE / "letsencrypt/live/voxgleam"
    issued = (live / "fullchain.pem").is_file() and (live / "privkey.pem").is_file()
    if not issued:
        log(
            "复用本机镜像，缺少时才下载。正在准备公网 IP 证书。若弹出 Let’s Encrypt 条款，请自行阅读并决定是否接受。"
        )
        method = ["--webroot", "-w", "/webroot"] if root else ["--standalone"]
        run(
            *DC,
            "run",
            "--rm",
            "--pull",
            "never",
            "--entrypoint",
            "certbot",
            "renew",
            "certonly",
            *method,
            "--preferred-profile",
            "shortlived",
            "--ip-address",
            ip,
            "--cert-name",
            "voxgleam",
            "--keep-until-expiring",
        )
    if not issued or not all(
        (STATE / "tls" / name).is_file() for name in ("fullchain.pem", "privkey.pem")
    ):
        run(
            *DC,
            "run",
            "--rm",
            "--pull",
            "never",
            "--entrypoint",
            "/bin/sh",
            "renew",
            "/ops/export.sh",
        )
    run(*DC, "up", "-d", "--pull", "never")
    if prev:
        run(*DC, "restart", "signal")
    status(json.loads(statefile.read_text()))


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        fail("已取消。")
    except subprocess.CalledProcessError as e:
        where = "Compose 配置"
        if "pull" in e.cmd:
            where = "镜像准备"
        if "certonly" in e.cmd:
            where = "证书申请（请检查上方的 ACME 提示以及公网 80 端口）"
        if "/ops/export.sh" in e.cmd:
            where = "证书导出"
        if "npm" in e.cmd:
            where = "安装锁定依赖"
        if "up" in e.cmd:
            where = "启动服务"
        fail(
            where
            + "失败，退出码 "
            + str(e.returncode)
            + "。已保留 .vox 目录，修正后运行 bash deploy.sh。"
        )
    except (OSError, ValueError) as e:
        fail(str(e))
