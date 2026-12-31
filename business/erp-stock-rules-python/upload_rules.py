from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
import unicodedata
from collections import Counter
from contextlib import contextmanager, suppress
from dataclasses import asdict, dataclass
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Error, TimeoutError, expect, sync_playwright


ROOT = Path(__file__).resolve().parent
ERP_AUTHORITY = re.compile(r"(?:vip)?erp[a-z]?[0-9]*\.superboss\.cc(?::443)?")
RULES_ROUTE = "/index.html#/stock/new_rule/"
RULES_URL = "https://erpa.superboss.cc" + RULES_ROUTE
LIST_REQUEST = "/stock/upload/newRule/ruleList"
UPLOAD_REQUEST = "/stock/upload/newRule/manual"
ACCOUNT_REQUEST = "/user/info"
ACCOUNT_FINGERPRINT_PREFIX = "erp-account-v2:"
LEGACY_ACCOUNT_PREFIX = "erp-account-v1:"
LEGACY_HOSTS = ("erpa.superboss.cc", "erpb.superboss.cc", "erp.superboss.cc", "viperp.superboss.cc")
UPLOAD_LIMIT_CODE = "20030013"
RETRY_SECONDS = 5 * 60
MAX_RETRIES = 2
CSV_PATH = ROOT / "output" / "全部上传规则.csv"


class PersonNeeded(RuntimeError):
    """The ERP shows a page that needs a person, so a browser without a window cannot continue."""


class LoginPage(PersonNeeded):
    """A login page was visible before accessing the rules."""


class PreflightError(RuntimeError):
    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


def launch_failure(exc):
    # Browser logs can include arguments, local paths and credentials. Keep only fixed indicators.
    text = str(exc).lower()
    if any(x in text for x in ("processsingleton", "singletonlock", "profile in use", "user data directory is already in use")):
        return PreflightError("CHROME_LOCK", "Chrome 专用档案被占用（ProcessSingleton）。")
    if "executable doesn't exist" in text or "distribution 'chrome' is not found" in text:
        return PreflightError("CHROME_MISSING", "找不到 Chrome 程序，请检查安装。")
    if any(x in text for x in ("access is denied", "eacces", "permission denied")):
        return PreflightError("CHROME_DENIED", "启动 Chrome 时访问被拒绝。")
    if isinstance(exc, TimeoutError) or "timeout" in text:
        return PreflightError("CHROME_TIMEOUT", "Chrome 启动超时（45 秒）。")
    exit_code = re.search(r"exitcode=(-?[0-9]{1,12})", text)
    detail = f"退出码 {exit_code[1]}" if exit_code else task_error_detail(exc)
    return PreflightError("CHROME_START", f"Chrome 启动失败（{type(exc).__name__} · {detail}）。")


class SessionRejected(PersonNeeded):
    """ERP business code 901 during a read, distinct from a login page or access denial."""


@dataclass(frozen=True)
class Rule:
    page_number: int
    name: str
    priority: str
    manual_status: str
    effective_status: str
    created_at: str

    @property
    def description(self):
        return f"{self.name}｜优先级 {self.priority}｜{self.created_at}"


def toolkit_profile(home):
    if sys.platform == "darwin":
        return home / "Library/Application Support/ERP Excel Sync/ChromeProfile"
    if sys.platform == "win32":
        local = Path(os.environ.get("LOCALAPPDATA") or home / "AppData/Local")
        return local / "ERP Excel Sync" / "ChromeProfile"
    return None


def toolkit_debug_browser(playwright, profile):
    # Check that the toolbox's own profile holds the debugging port.
    lock = profile / "SingletonLock"
    try:
        pid = lock.readlink().name.rsplit("-", 1)[-1]
        if not pid.isdecimal():
            return None
        command = subprocess.check_output(
            ["ps", "-p", pid, "-o", "command="], text=True, stderr=subprocess.DEVNULL
        )
        if str(profile) in command and "--remote-debugging-port=9229" in command:
            return playwright.chromium.connect_over_cdp("http://127.0.0.1:9229", timeout=3000)
    except (OSError, subprocess.CalledProcessError, Error):
        return None
    return None


def is_erp_location(parts):
    return parts.scheme == "https" and bool(ERP_AUTHORITY.fullmatch(parts.netloc.lower()))


def is_rules_page(url):
    parts = urlsplit(url)
    return (
        is_erp_location(parts)
        and parts.path == "/index.html" and parts.fragment.startswith("/stock/new_rule/")
    )


def is_spare_tab(url):
    # A run that met an expired login leaves its tab on the login page. Reuse it instead of adding one each time.
    parts = urlsplit(url)
    return url in {"about:blank", "chrome://newtab/", "chrome://new-tab-page/"} or (
        is_erp_location(parts) and parts.path == "/login.html"
    )


def browser_page(context, *, owns_browser):
    pages = context.pages
    existing = next((tab for tab in pages if is_rules_page(tab.url)), None)
    if existing:
        if owns_browser:
            # The dedicated profile can contain a blank tab restored from a previous run.
            for tab in pages:
                if tab.url == "about:blank" and tab.opener() is None:
                    tab.close()
        existing.bring_to_front()
        return existing, False
    if owns_browser:
        spare = next((tab for tab in pages if is_spare_tab(tab.url)), None)
        if spare:
            spare.bring_to_front()
            return spare, False
    return context.new_page(), True


def leave_local_network_undecided(context, page):
    # The ERP looks for print software on this computer. Without a window Chrome refuses that and remembers the refusal in
    # the profile, and the ERP then keeps covering the page with a notice, in later windows too. Undecided access stays
    # blocked, but nothing is remembered and the ERP shows no notice.
    cdp = context.new_cdp_session(page)
    for name in ("local-network-access", "local-network", "loopback-network"):
        with suppress(Error):  # Not every Chrome version knows all three names.
            cdp.send("Browser.setPermission", {"permission": {"name": name}, "setting": "prompt"})


def maximize(context, page):
    # A background run saves its own small window size in the profile, and the next window would open with it.
    with suppress(Error):
        cdp = context.new_cdp_session(page)
        window = cdp.send("Browser.getWindowForTarget")["windowId"]
        for state in ("normal", "maximized"):
            cdp.send("Browser.setWindowBounds", {"windowId": window, "bounds": {"windowState": state}})


@contextmanager
def open_browser(profile=None, announce=print, *, background=False):
    profile = profile or ROOT / ".runtime" / "chrome"
    announce("正在后台连接快麦…" if background else "正在打开快麦独立 Chrome…")
    if background:
        # Chrome's own default without a window is about 800 px wide. Give the ERP a desktop-sized page.
        view = {"headless": True, "viewport": {"width": 1920, "height": 1080}, "args": ["--restore-last-session"]}
    else:
        view = {"headless": False, "no_viewport": True, "args": ["--start-maximized", "--restore-last-session"]}
    with sync_playwright() as playwright:
        browser = toolkit_debug_browser(playwright, profile)
        if browser:
            page, created = browser_page(browser.contexts[0], owns_browser=False)
            try:
                yield page
            finally:
                if created and not page.is_closed():
                    page.close()
            return

        try:
            context = playwright.chromium.launch_persistent_context(
                profile,
                channel="chrome", timeout=45_000,
                ignore_default_args=["--use-mock-keychain", "--password-store=basic", "about:blank"],
                **view,
            )
        except Error as exc:
            raise launch_failure(exc) from exc
        # Playwright closes Chrome when this block ends. On macOS, Chrome starts its updater after about 19 seconds,
        # and context.close() would wait for the updater without a limit.
        page, _ = browser_page(context, owns_browser=True)
        leave_local_network_undecided(context, page)
        if not background:
            maximize(context, page)
        yield page


def matches_request(response, path):
    url = urlsplit(response.url)
    return (
        is_erp_location(url)
        and url.path == path
        and response.request.method == "POST"
    )


def reach_rules_page(page, announce=print, saved_cookies=(), *, allow_login=True, on_page=None, timeout=180):
    list_status_by_host = {}
    last_report = None
    login_reuse = "profile"

    def on_response(response):
        if matches_request(response, LIST_REQUEST):
            list_status_by_host[urlsplit(response.url).hostname] = response.status

    def report(parts, stage):
        nonlocal last_report
        if on_page is None:
            return
        host = parts.hostname or ""
        details = {
            "host": host if re.fullmatch(r"(?:[a-z0-9-]{1,63}\.)?superboss\.cc", host) else None,
            "stage": stage,
            "listStatus": list_status_by_host.get(host),
            "loginReuse": login_reuse,
        }
        if details != last_report:
            last_report = details
            on_page(details)

    panel = page.locator("#pane-1:visible")
    heading = panel.locator(".el-table__header th").filter(has_text=re.compile(r"^\s*规则名称\s*$"))
    login = page.locator("#login-btn")
    tried_cookie_hosts = set()
    tried_saved_login = False
    announced_login = False
    redirects = 0
    next_navigation = 0
    deadline = time.monotonic() + timeout
    page.on("response", on_response)
    try:
        report(urlsplit(page.url), "opening")
        if is_rules_page(page.url):
            page.reload(wait_until="domcontentloaded", timeout=30_000)
        else:
            page.goto(RULES_URL, wait_until="domcontentloaded", timeout=30_000)
        while time.monotonic() < deadline:
            parts = urlsplit(page.url)
            if is_erp_location(parts):
                if is_rules_page(page.url):
                    list_status = list_status_by_host.get(parts.hostname)
                    if heading.is_visible():
                        if list_status is None:
                            report(parts, "waiting_list")
                        elif 200 <= list_status < 300:
                            if login_reuse == "restoring":
                                login_reuse = "restored"
                            elif login_reuse == "required":
                                login_reuse = "login_completed"
                            report(parts, "ready")
                            return panel
                        else:
                            report(parts, "rules_page")
                            raise RuntimeError(f"快麦规则列表读取失败（HTTP {list_status}）。")
                    else:
                        report(parts, "rules_loading")
                elif parts.path == "/login.html":
                    report(parts, "login")
                else:
                    report(parts, "erp_other")
                if parts.path == "/login.html" and login.is_visible():
                    host = parts.hostname
                    if saved_cookies and host not in tried_cookie_hosts:
                        tried_cookie_hosts.add(host)
                        try:
                            origin = f"https://{host}"
                            current = {(c["name"], c["domain"], c["path"]) for c in page.context.cookies()}
                            missing = [c for c in saved_cookies if (
                                c["domain"] == host or
                                (c["domain"].startswith(".") and host.endswith(c["domain"]))
                            ) and (c["name"], c["domain"], c["path"]) not in current]
                            if missing:
                                page.context.add_cookies(missing)
                        except Error:
                            login_reuse = "required"
                        else:
                            if missing:
                                login_reuse = "restoring"
                                report(parts, "login")
                                page.goto(origin + RULES_ROUTE, wait_until="domcontentloaded", timeout=30_000)
                                continue
                    login_reuse = "required"
                    report(parts, "login")
                    if not allow_login:
                        raise LoginPage("快麦需要重新登录。请点击‘读取规则’，在专用 Chrome 登录后核对当前账号。")
                    if not tried_saved_login:
                        fields = page.locator("#login-company,#login-account,#login-password")
                        if fields.evaluate_all("fields => fields.length === 3 && fields.every(e => e.value.trim())"):
                            tried_saved_login = True
                            if not page.locator("#reading").is_checked():
                                page.locator('label[for="reading"]').click()
                            login.click()
                            page.wait_for_timeout(1500)
                            continue
                    if not announced_login:
                        announce("请在快麦专用 Chrome 中完成登录或验证码。")
                        announced_login = True
                elif parts.path in ("", "/", "/index.html") and not is_rules_page(page.url) and time.monotonic() >= next_navigation:
                    if redirects >= 3:
                        raise RuntimeError(f"快麦反复跳回首页（{parts.hostname}），请核对库存上传规则权限。")
                    redirects += 1
                    announce(f"正在进入库存上传规则（{parts.hostname}）")
                    page.goto(f"https://{parts.hostname}{RULES_ROUTE}", wait_until="domcontentloaded")
                    next_navigation = time.monotonic() + 3
            else:
                report(parts, "outside")
            page.wait_for_timeout(500)
    except Error as error:
        if last_report and last_report["stage"] == "opening":
            report(urlsplit(page.url), "opening")
        if page.is_closed():
            raise RuntimeError("快麦专用 Chrome 或规则页面已关闭，请重新读取规则。") from None
        network = re.search(r"\bnet::ERR_[A-Z0-9_]+\b", str(error))
        detail = f"（{network.group()}）" if network else ""
        if isinstance(error, TimeoutError):
            raise RuntimeError("快麦页面导航超时，请检查网络后重新读取规则。") from None
        raise RuntimeError(f"快麦页面无法打开{detail}，请重新读取规则。") from None
    finally:
        page.remove_listener("response", on_response)
    raise PersonNeeded("等待登录或上传规则页面加载超时。请确认当前账号有库存上传规则权限。")


def read_page(panel, expected_page, previous_rows=None):
    rows_script = r"""pane => {
        const pager = pane.querySelector('.el-pagination');
        const table = pane.querySelector('.el-table');
        if (!pager || !table || table.querySelector('.el-loading-mask:not([style*="display: none"])')) return null;
        const columns = [...table.querySelectorAll('.el-table__header th')].map(el => el.innerText.trim());
        const rows = [...table.querySelectorAll('.el-table__body-wrapper tr.el-table__row')];
        return {
            count: pager.querySelector('.el-pagination__total')?.innerText.match(/共\s*(\d+)\s*条记录/)?.[1],
            size: pager.querySelector('.el-pagination__sizes input')?.value,
            page: pager.querySelector('.el-pager .number.active')?.innerText,
            columns,
            rows: rows.map(row => [...row.cells].map(cell => cell.innerText.trim())),
        };
    }"""
    deadline = time.monotonic() + 15
    previous_snapshot = None
    while time.monotonic() < deadline:
        data = panel.evaluate(rows_script, timeout=2500)
        if data and all(str(data.get(key, "")).isdigit() for key in ("count", "size", "page")):
            total, size, number = (int(data[key]) for key in ("count", "size", "page"))
            if number == expected_page and len(data["rows"]) == max(0, min(size, total - (number - 1) * size)):
                rows = data["rows"]
                if rows != previous_rows and data == previous_snapshot:
                    return total, size, data["columns"], rows
                previous_snapshot = data
        panel.page.wait_for_timeout(300)
    raise RuntimeError(f"第 {expected_page} 页规则未加载完整，请重新打开工具。")


def collect_rules(panel):
    rules = []
    previous_rows = None
    page_number = 1
    expected_total = None
    required = ("规则名称", "优先级", "手动上传状态", "生效", "创建时间", "操作")
    while True:
        total, size, columns, rows = read_page(panel, page_number, previous_rows)
        if any(columns.count(label) != 1 for label in required):
            raise RuntimeError("上传规则表的列已变化，无法准确读取。")
        if expected_total is None:
            expected_total = total
        if total != expected_total:
            raise RuntimeError("读取期间规则总数发生变化，请重新抓取。")
        for cells in rows:
            fields = [" ".join(cells[columns.index(label)].split()) for label in required[:-1]]
            if not fields[0]:
                raise RuntimeError(f"第 {page_number} 页有规则名称为空。")
            rules.append(Rule(page_number, *fields))
        next_page = panel.locator(".el-pagination button.btn-next")
        if next_page.is_disabled():
            if len(rules) != total:
                raise RuntimeError(f"页面显示 {total} 条，实际读取 {len(rules)} 条。")
            return rules, {label: columns.index(label) + 1 for label in required}, page_number
        if len(rules) != page_number * size or len(rules) >= total:
            raise RuntimeError("分页条数与规则总数不一致。")
        next_page.click()
        previous_rows = rows
        page_number += 1


def export_rules(rules, output=CSV_PATH):
    output.parent.mkdir(parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(dir=output.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8-sig", newline="") as stream:
            writer = csv.writer(stream)
            writer.writerow(["选择编号", "规则名称", "优先级", "手动上传状态", "生效", "创建时间"])
            for number, rule in enumerate(rules, 1):
                values = (rule.name, rule.priority, rule.manual_status, rule.effective_status, rule.created_at)
                # Prevent rule names beginning with formula markers from becoming formulas in Excel.
                writer.writerow([number, *("'" + value if unicodedata.normalize("NFKC", value).lstrip().startswith(("=", "+", "-", "@")) else value for value in values)])
        os.replace(temp, output)
    finally:
        Path(temp).unlink(missing_ok=True)


def catalog_fingerprint(rules, url, *, legacy_host=None):
    if not is_erp_location(urlsplit(url)):
        raise RuntimeError("无法核对快麦规则所在站点。")
    payload = [legacy_host or "kuaimai-erp", [asdict(rule) for rule in rules]]
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


def read_account(page):
    origin = urlsplit(page.url)
    if not is_erp_location(origin) or origin.path != "/index.html":
        raise RuntimeError("快麦登录已失效或页面已离开，请重新读取规则。")
    # Ask the ERP for the authenticated account. Browser cookies can rotate
    # during a valid session. Only the identifiers leave the page context.
    try:
        info = page.evaluate("""
            async ({endpoint, origin}) => {
                if (location.origin !== origin) return {changed:true};
                const r = await fetch(endpoint, {cache:'no-store', mode:'same-origin', credentials:'same-origin',
                    redirect:'error', signal:AbortSignal.timeout(8000), headers:{'X-Requested-With':'XMLHttpRequest'}});
                if (!r.ok) return {status:r.status};
                let json;
                try { json=await r.json(); } catch { return {status:r.status, invalid:true}; }
                const code = /^-?[0-9]{1,9}$/.test(String(json?.result)) ? Number(json.result) : null;
                const valid = x => typeof x==='number' ? Number.isSafeInteger(x)&&x>0 :
                    typeof x==='string' && /^[1-9][0-9]*$/.test(x);
                const data=json?.data;
                const account=json?.result===1 && valid(data?.companyId) && valid(data?.id) ?
                    [String(data.companyId), String(data.id)] : null;
                return {status:r.status,code,account};
            }
        """, {"endpoint": ACCOUNT_REQUEST, "origin": f"https://{origin.hostname}"})
    except Error as exc:
        raise PreflightError("ACCOUNT_READ", f"账号接口读取失败（{origin.hostname} · {task_error_detail(exc)}）。") from exc
    if info.get("changed"):
        raise RuntimeError("读取账号时快麦站点变化，请重新读取规则。")
    if info.get("account"):
        return info["account"]
    status, code = info["status"], info.get("code")
    detail = f"{origin.hostname} · 账号接口 · HTTP {status}"
    if code is not None:
        detail += f" · 业务码 {code}"
    if info.get("invalid"):
        detail += " · 响应不是 JSON"
    if status == 403:
        raise PreflightError("ACCOUNT_DENIED", f"快麦拒绝访问（{detail}），请检查权限。")
    if status == 401 or code == 901:
        raise PreflightError("ACCOUNT_LOGIN", f"快麦要求重新登录（{detail}）。")
    raise PreflightError("ACCOUNT_READ", f"快麦未返回有效的账号信息（{detail}），请核对登录。")


def account_fingerprint(account, *, legacy_host=None):
    # ERP shards can rotate between runs. Bind to the company and user across shards.
    prefix = LEGACY_ACCOUNT_PREFIX if legacy_host else ACCOUNT_FINGERPRINT_PREFIX
    payload = [legacy_host, *account] if legacy_host else account
    return prefix + hashlib.sha256(json.dumps(payload).encode()).hexdigest()


def session_fingerprint(page):
    return account_fingerprint(read_account(page))


def verify_approval(account, rules, url, expected_session, expected_catalog):
    # Old schedules hashed the initial host into both approvals. Verify the same pair.
    hosts = LEGACY_HOSTS if expected_session.startswith(LEGACY_ACCOUNT_PREFIX) else (None,)
    for host in hosts:
        if account_fingerprint(account, legacy_host=host) == expected_session:
            if catalog_fingerprint(rules, url, legacy_host=host) != expected_catalog:
                raise RuntimeError("快麦规则清单已变化，本批未提交。请刷新清单后重新选择。")
            return
    raise RuntimeError("快麦账号与上次核对记录不一致，本批未提交。请重新读取规则并确认当前账号。")


def rule_identity(rule):
    return rule.name, rule.priority, rule.created_at


def parse_selection(value, count):
    tokens = re.split(r"[\s,，、]+", value.strip())
    if any(not re.fullmatch(r"[1-9][0-9]*", token) or int(token) > count for token in tokens):
        raise ValueError(f"请输入 1 到 {count} 的编号，多个编号使用逗号或空格隔开。")
    return list(dict.fromkeys(map(int, tokens)))


def go_to_page(panel, current, target):
    while current != target:
        _, _, _, before = read_page(panel, current)
        step = 1 if target > current else -1
        direction = "next" if step == 1 else "prev"
        panel.locator(f".el-pagination button.btn-{direction}").click()
        current += step
        read_page(panel, current, before)
    return current


LINK_TIMEOUT_MS = 15_000
DIALOG_TIMEOUT_MS = 5_000


class LinkTimeout(RuntimeError):
    """The upload confirmation was never reached."""


class UnexpectedUpload(RuntimeError):
    """An upload request was observed before confirmation."""


def link_obstacle(action, error):
    # Retain categories only. Playwright call logs can include customer data and HTML.
    text = str(error)
    for marker, label in (("intercepts pointer events", "其他元素遮挡"),
                          ("not stable", "按钮位置不稳定"),
                          ("detached", "表格刷新"),
                          ("not attached", "表格刷新"),
                          ("not visible", "按钮不可见"),
                          ("not enabled", "按钮禁用")):
        if marker in text:
            if label == "其他元素遮挡" and "el-loading-mask" in text:
                return "加载遮罩"
            return label
    if not action.count():
        return "未找到上传链接"
    if action.evaluate("a => a.matches('.is-disabled, [disabled], [aria-disabled=true]')", timeout=1000):
        return "按钮禁用"
    return "点击响应超时"


def rule_dialog(panel, rule, columns, issues=None):
    page = panel.page
    row = panel.locator(".el-table__body-wrapper tr.el-table__row:visible")
    for label, value in (("规则名称", rule.name), ("优先级", rule.priority), ("创建时间", rule.created_at)):
        cell = page.locator(f"td:nth-child({columns[label]})")
        row = row.filter(has=cell.get_by_text(value, exact=True))
    expect(row).to_have_count(1, timeout=4000)
    manual = row.locator(f'td:nth-child({columns["手动上传状态"]})')
    expect(manual).to_have_text("启用", timeout=2000)
    action = row.locator(f'td:nth-child({columns["操作"]}) a.el-link').filter(
        has_text=re.compile(r"^\s*上传库存\s*$"))
    dialog = page.get_by_role("dialog", name="确认", exact=True)
    if dialog.count():
        raise RuntimeError("页面已有确认框，无法判断所属规则，已停止。")
    issue = None
    try:
        action.and_(page.locator("a:not(.is-disabled)")).click(timeout=LINK_TIMEOUT_MS)
    except TimeoutError as exc:
        issue = "点击响应超时" if dialog.count() else link_obstacle(action, exc)
    # The click handler can have run even when Playwright timed out. Wait for
    # its dialog before deciding whether a clean reload is appropriate.
    try:
        dialog.wait_for(state="visible", timeout=DIALOG_TIMEOUT_MS)
    except TimeoutError:
        raise LinkTimeout(issue or "确认框未出现") from None
    if issue and issues is not None:
        issues.append(issue + "，确认框已出现")
    name_pattern = r"\s+".join(re.escape(part) for part in rule.name.split())
    pattern = re.compile(rf"^\s*确认按照规则\s+{name_pattern}\s+上传库存[？?]\s*$")
    message = page.locator(".el-message-box__message").filter(has_text=pattern)
    checked = dialog.filter(has=message)
    try:
        checked.wait_for(state="visible", timeout=2000)
    except TimeoutError:
        raise RuntimeError("确认框内容与所选规则不符，已停止。") from None
    return checked


def open_rule(panel, rule, columns, number, session, fingerprint, announce, issues, check_request):
    for attempt in range(2):
        check_request()
        try:
            return panel, columns, rule_dialog(panel, rule, columns, issues)
        except LinkTimeout as exc:
            issues.append(str(exc))
            page = panel.page
            check_request()
            if not is_rules_page(page.url):
                raise RuntimeError(f"打开上传确认框失败（{exc}），已离开规则页。请核对登录。") from None
            if not session or not fingerprint:
                raise RuntimeError(f"打开上传确认框失败（{exc}），缺少可复核的账号或清单。") from None
            if page.get_by_role("dialog", name="确认", exact=True).count():
                raise RuntimeError("确认框延迟出现，请核对后再操作。") from None
            if attempt:
                if session_fingerprint(page) != session:
                    raise RuntimeError("快麦登录账号已变化，请重新读取规则。") from None
                check_request()
                raise
            announce(f"规则 #{number} 打开确认框超时（{exc}），正在刷新并核对原规则。")
            panel = reach_rules_page(page, announce, allow_login=False)
            rules, columns, last = collect_rules(panel)
            if session_fingerprint(page) != session:
                raise RuntimeError("刷新后快麦登录账号已变化，已停止。")
            if catalog_fingerprint(rules, page.url) != fingerprint or select_rules(rules, [number])[0][1] != rule:
                raise RuntimeError("刷新后快麦规则清单已变化，已停止。")
            go_to_page(panel, last, rule.page_number)


def select_rules(rules, numbers):
    if not isinstance(numbers, list) or not numbers or any(
        type(number) is not int or not 1 <= number <= len(rules) for number in numbers
    ) or len(set(numbers)) != len(numbers):
        raise ValueError("规则选择无效，请重新选择要操作的编号。")
    selected = [(number, rules[number - 1]) for number in numbers]
    unavailable = [f"{n}. {rule.description}" for n, rule in selected if rule.manual_status != "启用"]
    if unavailable:
        raise RuntimeError("以下规则的手动上传未启用，本批未提交\n" + "\n".join(unavailable))
    identities = Counter(map(rule_identity, rules))
    ambiguous = [f"{n}. {rule.description}" for n, rule in selected if identities[rule_identity(rule)] != 1]
    if ambiguous:
        raise RuntimeError("以下规则的名称、优先级和创建时间完全相同，无法唯一定位，本批未提交\n" + "\n".join(ambiguous))
    return selected


class TaskReadError(RuntimeError):
    """A read-only request failed without an explicit login or permission denial."""


def task_snapshot(page):
    """Only query the current ERP shard. Use server time so local clock skew cannot select an older task."""
    origin = urlsplit(page.url)
    if not is_erp_location(origin) or origin.path != "/index.html":
        raise PersonNeeded("快麦任务中心登录已失效，请读取规则后登录。")
    snapshot = page.evaluate("""
      async origin => {
        if (location.origin !== origin) return null;
        const get = async path => {
          // Do not expose response text, query parameters, credentials or personal data.
          const endpoint = path.split('?')[0];
          const failure = (kind, status, code=null) => ({failure:true, endpoint, kind, status, code});
          let r;
          try {
            r = await fetch(path, {credentials:'same-origin', mode:'same-origin', cache:'no-store',
              redirect:'error', signal:AbortSignal.timeout(8000), headers:{'X-Requested-With':'XMLHttpRequest'}});
          } catch (error) {
            return failure(error.name==='TimeoutError'?'timeout':'network', null);
          }
          if (!r.ok) return failure('http', r.status);
          let j;
          try { j = await r.json(); } catch { return failure('json', r.status); }
          if (j?.result !== 1) {
            const code = /^-?[0-9]{1,9}$/.test(String(j?.result)) ? Number(j.result) : null;
            return failure('business', r.status, code);
          }
          return {time:Date.parse(r.headers.get('Date')), data:j.data};
        };
        const user = await get('/user/info');
        if (user.failure) return user;
        const now = user.time;
        if (!Number.isFinite(now)) return null;
        const params = new URLSearchParams({startTime:now-7*86400000, endTime:now+60000, module:0,
          status:'', pageNo:1, pageSize:50, api_name:'item_task_pages'});
        const tasks = await get('/item/task/pages?'+params);
        if (tasks.failure) return tasks;
        if (!Array.isArray(tasks.data?.list)) return null;
        const {name,nick,companyId,id} = user.data;
        return {time:tasks.time, account:[String(companyId),String(id)], staff:[name,nick].filter(Boolean),
          rows:tasks.data.list.map(({id,content,opTime,module,progress,status,staffName})=>
            ({id,content,opTime,module,progress,status,staffName}))};
      }
    """, f"https://{origin.hostname}")
    if snapshot and snapshot.get("failure"):
        endpoint = "账号接口" if snapshot["endpoint"] == "/user/info" else "任务列表接口"
        status, code = snapshot["status"], snapshot["code"]
        category = {"network": "网络请求失败", "timeout": "请求超时", "json": "响应格式异常",
                    "business": "业务请求被拒绝", "http": "请求失败"}[snapshot["kind"]]
        detail = f"{origin.hostname} · {endpoint} · {category}"
        if status is not None:
            detail += f" · HTTP {status}"
        if code is not None:
            detail += f" · 业务码 {code}"
        if code == 901 and status == 200:
            raise SessionRejected(f"快麦登录状态失效（{detail}）。")
        if status == 401 or code == 901:
            raise PersonNeeded(f"快麦要求重新登录（{detail}）。请点击「读取规则」登录。")
        if status == 403:
            raise RuntimeError(f"快麦拒绝访问（{detail}），请核对权限。")
        raise TaskReadError(detail)
    if not snapshot or not snapshot['time'] or not snapshot['staff']:
        raise RuntimeError("无法核对快麦任务中心的时间或操作人。")
    return snapshot


def matches_rule_task(row, name):
    return (row.get("module") == 0
            and re.fullmatch(r"根据规则\s+" + re.escape(name) + r"\s+(?:条件|勾选)上传库存",
                             (row.get("content") or "").strip()) is not None)


def matches_task(row, name, snapshot):
    return row.get("staffName") in snapshot["staff"] and matches_rule_task(row, name)


class ProgressPending(RuntimeError):
    """A task row exists but is not ready to report a percentage yet."""


def task_percent(row):
    if row.get("status") in (None, 0) or (row.get("status") == 1 and row.get("progress") is None):
        raise ProgressPending("库存任务已出现，但进度尚未就绪。")
    if row.get("status") not in (1, 2):
        raise RuntimeError("库存任务已终止、失败或状态异常，请到快麦任务中心核对。")
    value = row.get("progress")
    if type(value) not in (int, float) or not 0 <= value <= 100:
        raise RuntimeError("快麦未返回有效的任务进度。")
    return value


def new_task_row(before, current, name):
    old_ids = {row["id"] for row in before["rows"]}
    candidates = [row for row in current["rows"] if row["id"] not in old_ids
                  and before["time"] <= row["opTime"] <= before["time"] + 60000
                  and matches_task(row, name, current)]
    if len(candidates) > 1:
        raise RuntimeError("发现多个同名新任务，无法确定本次进度，请到快麦核对。")
    if not candidates:
        return None
    return candidates[0]


def task_details(row):
    return {"id": row["id"], "opTime": row["opTime"], "percent": task_percent(row)}


def new_task(before, current, name):
    row = new_task_row(before, current, name)
    return task_details(row) if row else None


def task_error_detail(error):
    """Report only known failure categories; Chrome exceptions can contain profile paths and request data."""
    if isinstance(error, TaskReadError):
        return str(error)
    text = str(error)
    match = re.search(r"任务中心 HTTP [1-5][0-9]{2}|net::ERR_[A-Z_]{2,64}", text)
    if match:
        return match.group()
    for marker, label in (("无法查看库存任务", "任务中心业务请求被拒绝"),
                          ("Failed to fetch", "网络请求失败"),
                          ("Timeout", "请求超时"),
                          ("ProcessSingleton", "Chrome 档案占用"),
                          ("Target page, context or browser has been closed", "浏览器或页面关闭"),
                          ("Unexpected token", "接口响应不是有效 JSON")):
        if marker in text:
            return label
    return "浏览器读取异常"


def bind_task(page, before, name, session):
    # The upload has already been accepted. Only read the task list from here on.
    identity = None
    failures = 0
    reads = 0
    for attempt in range(30):
        if attempt:
            page.wait_for_timeout(2000)
        try:
            current = task_snapshot(page)
        except (Error, TaskReadError) as exc:
            failures += 1
            if failures >= 3:
                raise RuntimeError(f"关联新任务时连续 3 次读取任务中心失败（{task_error_detail(exc)}）。") from None
            continue
        failures = 0
        if account_fingerprint(current["account"]) != session:
            raise RuntimeError("读取任务时快麦账号已变化。")
        reads += 1
        row = new_task_row(before, current, name)
        if not row:
            continue
        key = (row["id"], row["opTime"])
        if identity is not None and identity != key:
            raise RuntimeError("同名新任务编号或时间变化，请到快麦核对。")
        identity = key
        try:
            return dict(task_details(row), host=urlsplit(page.url).hostname)
        except ProgressPending:
            continue
    if identity is not None:
        raise RuntimeError(f"库存任务进度仍未就绪（30 次查询，成功读取 {reads} 次），请到快麦核对。")
    # Explain failed matching without exposing staff names, rules, task IDs or response bodies.
    old_ids = {item["id"] for item in before["rows"]}
    fresh = [item for item in current["rows"] if item["id"] not in old_ids and item.get("module") == 0]
    same = [item for item in fresh if item.get("staffName") in current["staff"]]
    matching = [item for item in same if matches_task(item, name, current)]
    raise RuntimeError(f"未找到本次新建的库存任务。30 次查询中成功读取 {reads} 次，"
                       f"最后一次返回 {len(current['rows'])} 条，新增库存任务 {len(fresh)} 条，"
                       f"同操作人 {len(same)} 条，其中规则匹配 {len(matching)} 条，提交后 60 秒内匹配 0 条。")


def tracked_percent(snapshot, job):
    task = job["task"]
    if account_fingerprint(snapshot["account"]) != job["session"]:
        raise RuntimeError("查询任务进度时快麦账号已变化。")
    rows = [row for row in snapshot["rows"] if row["id"] == task["id"]]
    if not rows:
        raise ProgressPending("未能定位原库存任务，请在任务中心核对。")
    if (len(rows) != 1 or rows[0]["opTime"] != task["opTime"]
            or not matches_task(rows[0], job["name"], snapshot)):
        raise RuntimeError("原任务时间、操作人或规则不符，请在任务中心核对。")
    return task_percent(rows[0])


def watch_task(job, report):
    # Windows may still be releasing the Chrome profile used for submission.
    # Reopen only this read-only job. Never retry the upload from this path.
    for attempt in range(3):
        try:
            return watch_once(job, report)
        except SessionRejected as exc:
            return {"id": job["task"]["id"], "loginRequired": str(exc), "sessionRejected": True}
        except PersonNeeded as exc:
            return {"id": job["task"]["id"], "loginRequired": str(exc)}
        except Error as exc:
            if attempt == 2:
                reason = "打开任务中心超时" if isinstance(exc, TimeoutError) else "无法连接快麦专用 Chrome 或任务中心"
                raise RuntimeError(f"{reason}（{task_error_detail(exc)}），已重新连接两次，请检查登录和浏览器占用。") from None
            for _ in range(10):
                if Path(job["cancelFile"]).exists():
                    return {"cancelled": True}
                time.sleep(0.5)


def watch_once(job, report):
    task = job["task"]
    host = task["host"]
    if not ERP_AUTHORITY.fullmatch(host):
        raise RuntimeError("库存任务站点无效。")
    cancel = Path(job["cancelFile"])
    url = f"https://{host}/index.html#/index/task_center/"
    with sync_playwright() as playwright:
        browser = toolkit_debug_browser(playwright, Path(job["profile"]))
        context = browser.contexts[0] if browser else playwright.chromium.launch_persistent_context(
            job["profile"], channel="chrome", headless=True,
            ignore_default_args=["--use-mock-keychain", "--password-store=basic"])
        page = context.new_page() if browser else context.pages[0]
        if not browser:
            leave_local_network_undecided(context, page)
        try:
            if cancel.exists():
                return {"cancelled": True}
            if job.get("restoreLogin"):
                # Only reuse existing sessions. Never submit a login form or an upload here.
                panel = reach_rules_page(page, lambda _: None, job.get("cookies", ()), allow_login=False, timeout=45)
                rules, _, _ = collect_rules(panel)
                if catalog_fingerprint(rules, page.url) != job["fingerprint"]:
                    raise RuntimeError("跟进原任务时规则清单已变化，请核对原任务。")
            else:
                page.goto(url, wait_until="domcontentloaded", timeout=30000)
            deadline = time.monotonic() + 480
            failures = 0
            percent = task["percent"]
            while not cancel.exists():
                try:
                    percent = tracked_percent(task_snapshot(page), job)
                except (Error, TaskReadError, ProgressPending) as exc:
                    failures += 1
                    if failures >= 3:
                        if isinstance(exc, ProgressPending):
                            raise
                        # Release Chrome before the scheduler waits. Keep the original task binding.
                        return {"id": task["id"], "readFailure": f"连续 3 次查询失败（{task_error_detail(exc)}）"}
                else:
                    failures = 0
                    if job.get("restoreLogin"):
                        # tracked_percent checked the account, task, operator, time and rule on this host.
                        return {"percent": percent, "id": task["id"], "host": urlsplit(page.url).hostname}
                    if percent >= 80 or time.monotonic() >= deadline:
                        return {"percent": percent, "id": task["id"]}
                    report(percent)
                for _ in range(10):
                    if cancel.exists():
                        break
                    time.sleep(0.5)
            return {"cancelled": True}
        finally:
            # As in open_browser, Playwright closes a browser that this function started.
            if browser:
                page.close()


def confirm_upload(page, dialog, success, capacity_alert, trace):
    with page.expect_response(lambda response: matches_request(response, UPLOAD_REQUEST), timeout=20_000) as waiting:
        dialog.get_by_role("button", name="确定", exact=True).click(timeout=5000)
    response = waiting.value
    trace(f"上传接口 HTTP {response.status}，等待受理提示")
    if response.ok:
        expect(success.or_(capacity_alert).first).to_be_visible(timeout=10_000)
    else:
        try:
            capacity_alert.wait_for(state="visible", timeout=2500)
        except TimeoutError:
            raise RuntimeError(f"快麦返回 HTTP {response.status}") from None
    if capacity_alert.is_visible():
        capacity_alert.get_by_role("button", name="确定", exact=True).click(timeout=5000)
        expect(capacity_alert).to_be_hidden()
        return False
    if not response.ok:
        raise RuntimeError(f"快麦返回 HTTP {response.status}")
    expect(success).to_be_visible(timeout=1000)
    return True


def remaining_rows(selected, start):
    return [{"number": number, "status": "未处理"} for number, _ in selected[start:]]


def run_batch(panel, selected, current_page, columns, preview, announce=print, *, expected_session=None, expected_catalog=None, on_row=None, track=False, trace=lambda *_: None, blocked=None):
    page = panel.page
    success = page.locator(".el-message--success:visible").get_by_text("操作成功", exact=True)
    capacity_alert = page.get_by_role("dialog").filter(
        has_text=re.compile(r"已达到库存上传任务上限|批量库存上传任务正在执行\s*[,，]?\s*请勿重复操作")
    ).filter(
        has_text=re.compile(rf"类型码\s*[：:]\s*{UPLOAD_LIMIT_CODE}\b")
    )
    results = []
    task = None

    def record(number, rule, status):
        row = {"number": number, "status": status}
        if issues:
            row["linkIssues"] = issues.copy()
        results.append(row)
        message = f"{number:2}. {rule.description} · {status}"
        if on_row is None:
            announce(message)
        else:
            on_row(message, row)

    for index, (number, rule) in enumerate(selected):
        announce(f"正在处理 {index + 1}/{len(selected)} · {rule.description}")
        confirmation_started = False
        issues = []
        request_seen = False

        def observe(request):
            nonlocal request_seen
            if urlsplit(request.url).path == UPLOAD_REQUEST:
                request_seen = True
                trace("已观察到上传请求")

        def check_request():
            if request_seen:
                raise UnexpectedUpload("确认前检测到库存上传请求，结果待核实，请到快麦核对。")

        page.on("request", observe)
        try:
            expect(success).to_have_count(0, timeout=8000)
            current_page = go_to_page(panel, current_page, rule.page_number)
            trace("定位上传按钮，等待确认框")
            panel, columns, dialog = open_rule(panel, rule, columns, number, expected_session,
                                               expected_catalog, announce, issues, check_request)
            trace("已定位确认框，核对账号")
            if expected_session is not None and session_fingerprint(page) != expected_session:
                raise RuntimeError("快麦登录账号已变化，请重新读取规则。")
            check_request()
            if preview:
                dialog.get_by_role("button", name="取消", exact=True).click()
                expect(dialog).to_be_hidden()
                status = "已核对并取消"
            else:
                if track:
                    try:
                        before = task_snapshot(page)
                    except (Error, TaskReadError) as exc:
                        if blocked:
                            raise PreflightError("CAPACITY_READ", "提交前容量复核失败 · " + task_error_detail(exc)) from exc
                        raise
                    if account_fingerprint(before["account"]) != expected_session:
                        raise RuntimeError("提交前快麦账号已变化。")
                    if blocked and blocked(before):
                        dialog.get_by_role("button", name="取消", exact=True).click(timeout=5000)
                        expect(dialog).to_be_hidden()
                        check_request()
                        return {"complete": False, "waiting": True,
                                "rows": [{"number": number, "status": "等待空位"}]}
                check_request()
                confirmation_started = True
                trace("准备点击确定")
                if not confirm_upload(page, dialog, success, capacity_alert, trace):
                    busy_row = {"number": number, "status": "等待重试"}
                    if issues:
                        busy_row["linkIssues"] = issues.copy()
                    return {
                        "complete": False,
                        "rows": [*results, busy_row, *remaining_rows(selected, index + 1)],
                        "retry": {"code": UPLOAD_LIMIT_CODE, "number": number},
                    }
                status = "快麦已受理"
            record(number, rule, status)
            if track and not preview:
                try:
                    task = bind_task(page, before, rule.name, expected_session)
                except (Error, RuntimeError) as exc:
                    return {"complete": False, "rows": results,
                            "error": "已受理，进度待核实。" + str(exc).splitlines()[0]}
        except (Error, AssertionError, RuntimeError, KeyboardInterrupt) as exc:
            uncertain = confirmation_started or request_seen
            trace(f"确认已开始={confirmation_started} · 已观察到请求={request_seen}", exc)
            status = "结果待核实" if uncertain else "未提交"
            record(number, rule, status)
            results.extend(remaining_rows(selected, index + 1))
            if not uncertain and isinstance(exc, (PreflightError, SessionRejected)) and len(selected) == 1:
                return {"complete": False, "rows": results, "error": str(exc),
                        "preflight": getattr(exc, "code", "ACCOUNT_LOGIN")}
            if isinstance(exc, LinkTimeout) and not uncertain:
                return {"complete": False, "rows": results, "linkTimeout": True,
                        "error": "刷新后仍无法打开上传确认框，未提交（" + " → ".join(issues) + "）。"}
            if uncertain and isinstance(exc, TimeoutError):
                return {"complete": False, "rows": results, "error": "确认或受理回执超时，结果待核实，请到快麦核对。"}
            detail = str(exc).splitlines() or ["操作中断"]
            return {"complete": False, "rows": results, "error": detail[0]}
        finally:
            page.remove_listener("request", observe)
    return {"complete": True, "rows": results, **({"task": task} if task else {})}


def main():
    parser = argparse.ArgumentParser(description="在快麦 ERP 专用 Chrome 中选择上传库存规则。")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--list", action="store_true", help="读取并导出所有上传规则")
    mode.add_argument("--preview", metavar="编号", help="逐条打开确认框并取消")
    parser.add_argument("--interval-minutes", type=int, default=10, help="相邻规则间隔分钟数，默认 10")
    parser.add_argument("--continuous", action="store_true", help="最后一条受理后按相同间隔回到第一条")
    args = parser.parse_args()
    if args.interval_minutes < 1:
        parser.error("间隔必须为正整数分钟。")
    if args.continuous and (args.list or args.preview is not None):
        parser.error("连续上传只适用于手动选择的规则。")

    try:
        saved_profile = toolkit_profile(Path.home())
        profile = saved_profile if saved_profile and saved_profile.is_dir() else None
        with open_browser(profile) as page:
            panel = reach_rules_page(page)
            rules, columns, last_page = collect_rules(panel)
            approved_session = session_fingerprint(page)
            approved_catalog = catalog_fingerprint(rules, page.url)
            export_rules(rules)
            print(f"共 {len(rules)} 条规则，清单已保存到 {CSV_PATH}", flush=True)
            for number, rule in enumerate(rules, 1):
                print(f"{number:2}. {rule.description}｜手动上传 {rule.manual_status}｜{rule.effective_status}")
            if args.list or not rules:
                return 0

            if args.preview is not None:
                numbers = parse_selection(args.preview, len(rules))
            else:
                while True:
                    value = input("\n请输入要上传的编号（逗号或空格隔开，回车执行，留空退出）：")
                    if not value.strip():
                        return 0
                    try:
                        numbers = parse_selection(value, len(rules))
                        break
                    except ValueError as exc:
                        print(exc)
            selected = select_rules(rules, numbers)
            preview = args.preview is not None
            index = 0
            retries = 0
            skipped = False
            while True:
                current = selected if preview else [selected[index]]
                started = time.monotonic()
                result = run_batch(panel, current, last_page, columns, preview,
                                   expected_session=approved_session, expected_catalog=approved_catalog)
                retry = result.get("retry")
                if not preview and result.get("linkTimeout"):
                    skipped = True
                    print(result["error"] + "本轮跳过。", flush=True)
                elif preview or (not retry and not result["complete"]):
                    break
                if retry and retries < MAX_RETRIES:
                    retries += 1
                    seconds = RETRY_SECONDS
                    print(f"快麦任务忙，5 分钟后重试当前规则（第 {retries}/{MAX_RETRIES} 次）。", flush=True)
                else:
                    if retry:
                        skipped = True
                        print(f"规则 {retry['number']} 两次重试仍未受理，本轮跳过。", flush=True)
                    retries = 0
                    index += 1
                    if index == len(selected):
                        if not args.continuous:
                            return 1 if skipped else 0
                        index = 0
                    interval = args.interval_minutes * 60
                    elapsed = time.monotonic() - started
                    seconds = max(1, math.ceil(elapsed / interval)) * interval - elapsed
                print(f"约 {math.ceil(seconds)} 秒后处理规则 {selected[index][0]}，按 Ctrl+C 停止。", flush=True)
                time.sleep(seconds)
                panel = reach_rules_page(page, allow_login=False)
                current_rules, columns, last_page = collect_rules(panel)
                if approved_session != session_fingerprint(page) or approved_catalog != catalog_fingerprint(current_rules, page.url):
                    raise RuntimeError("等待期间快麦会话或规则清单已变化，请核对已受理规则后重新选择。")
            if not result["complete"]:
                print(f'本批停止。{result["error"]}')
                for item in result["rows"]:
                    if item["status"] == "未处理":
                        print(f'{item["number"]:2}. {rules[item["number"] - 1].description} · 未处理')
                return 1
            return 0
    except (EOFError, KeyboardInterrupt):
        print("\n已退出。")
        return 130
    except (Error, RuntimeError, ValueError, OSError) as exc:
        print(f"运行停止。{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
