"""使用独立 Chrome 的千牛会话，读取生意参谋商品 360 旧版流量来源。"""
from contextlib import contextmanager
from datetime import datetime, timedelta
import html
import re
import time
import unicodedata
from urllib.parse import urlencode, urlsplit

from playwright.sync_api import sync_playwright

import qianniu
from remind import BEIJING
from traffic_state import Restricted

RANK = "https://sycm.taobao.com/cc/item_rank?dateType=recent7"
SEARCH = "/cc/common/item/search.json"
FLOW = "/flow/v6/item/crowdtype/source/v3.json"
CHANNELS = {"手淘搜索": "DEGI", "手淘推荐": "KLNP", "内容广告": "RSUW"}
METRICS = ("uv", "cltCnt", "cartByrCnt", "payItmCnt")


@contextmanager
def open_shop(state):
    state.check()
    qianniu.LOCAL.mkdir(mode=0o700, parents=True, exist_ok=True)
    with sync_playwright() as playwright:
        browser = qianniu.launch_browser(playwright, headless=False)
        try:
            auth = qianniu.AUTH_STATE
            context = browser.new_context(storage_state=str(auth) if auth.is_file() else None,
                                          timezone_id="Asia/Shanghai", locale="zh-CN")
            page = context.new_page()
            page.goto(qianniu.first_page_url(), wait_until="domcontentloaded")
            print("正在核对千牛店铺，若出现登录或验证窗口，请在千牛完成。", flush=True)
            qianniu.verify_seller(page, timeout=300_000)
            qianniu.save_auth(context)
            sycm = context.new_page()
            state.request("商品排行", lambda: enter_rank(sycm))
            qianniu.save_auth(context)
            yield sycm
        finally:
            browser.close()


def check_access(page):
    if urlsplit(page.url).hostname != "sycm.taobao.com" or "login" in urlsplit(page.url).path.lower():
        raise RuntimeError("生意参谋登录失效，请重新登录千牛")
    if page.locator('iframe[src*="/punish/"]:visible, .btn_slide:visible').count():
        raise Restricted("生意参谋出现安全提示或验证要求")
    for frame in page.frames:
        if "/punish/" in frame.url and frame.frame_element().is_visible():
            raise Restricted("生意参谋出现安全提示或验证要求")
    if page.get_by_text(re.compile("异常访问行为|限制访问|访问过于频繁|请拖动下方滑块")).first.is_visible():
        raise Restricted("生意参谋限制访问")


def enter_rank(page):
    response = page.goto(RANK, wait_until="domcontentloaded")
    if response and response.status in (403, 429):
        raise Restricted("生意参谋拒绝访问")
    for _ in range(60):
        page.wait_for_timeout(500)
        check_access(page)
        if (page.get_by_text(qianniu.SELLER, exact=True).first.is_visible()
                and page.get_by_text("商品排行", exact=True).first.is_visible()
                and page.get_by_text(re.compile(r"ID[:：]\s*\d{8,}")).first.is_visible()):
            return
    raise RuntimeError("未核实生意参谋店铺或商品排行未加载，停止采集")


def normalize(value):
    text = unicodedata.normalize("NFKC", html.unescape(str(value or "")))
    return re.sub(r"[\s·•]+", "", text).casefold()


def match_product(products, code, name):
    """同货号多链接时不能选首条，要求货号和标题中的款名同时匹配。"""
    found = {}
    for product in products:
        if normalize(product.get("itemNO")) != normalize(code):
            continue
        title = normalize(product.get("title"))
        label = re.search("【([^】]+)】", title)
        if normalize(name) != (label[1] if label else title):
            continue
        item_id = str(product.get("id", ""))
        if item_id.isdigit():
            found[item_id] = product
    return next(iter(found)) if len(found) == 1 else None


def query(page, path, days, end, /, **params):
    check_access(page)
    if end != datetime.now(BEIJING).date() - timedelta(days=1):
        raise RuntimeError("已跨北京时间零点，请重新采集")
    token = next((c["value"] for c in page.context.cookies(RANK) if c["name"] == "_tb_token_"), "")
    start = end - timedelta(days=days-1)
    qs = urlencode(dict(dateType=f"recent{days}", dateRange=f"{start}|{end}", token=token, **params))
    page.evaluate("""path => {
        window.pendingTraffic = {done:false};
        const job = window.pendingTraffic;
        fetch(path, {cache:'no-store', signal:AbortSignal.timeout(20000)})
            .then(r => {
                job.status = r.status;
                return r.ok && !r.redirected ? r.json() : null;
            })
            .then(data => job.data=data).catch(() => {}).finally(() => job.done=true);
    }""", path + "?" + qs)
    deadline = time.monotonic() + 35
    while True:
        page.wait_for_timeout(500)
        check_access(page)
        job = page.evaluate("() => window.pendingTraffic")
        if not job or time.monotonic() > deadline:
            raise RuntimeError("页面变化或查询超时，本次已停止")
        if job["done"]:
            payload = job.get("data")
            if job.get("status") in (403, 429) or (isinstance(payload, dict) and (
                    payload.get("code") in (403, 429, "403", "429")
                    or "FAIL_SYS_USER_VALIDATE" in str(payload.get("ret"))
                    or re.search("限制访问|异常访问|频繁|验证", str(payload.get("message"))))):
                raise Restricted("生意参谋限制访问或要求验证")
            break
    if not isinstance(payload, dict) or payload.get("code") != 0 or not isinstance(payload.get("data"), list):
        raise RuntimeError("生意参谋请求未成功，请检查千牛登录、验证提示或网页接口变化")
    return payload["data"]


def search(page, name, end, state):
    results = []
    for number in range(1, 6):
        rows = state.request("商品搜索", lambda: query(
            page, SEARCH, 30, end, keyword=name, pageSize=20, page=number))
        results.extend(rows)
        if len(rows) < 20:
            return results
    raise RuntimeError(f"{name} 搜索结果过多，无法确认唯一商品")


def parse_flow(rows, item_id, end):
    cells = {}
    for row in rows:  # 只读一级来源，子渠道访客会重叠
        name = row["pageName"]["value"]
        if name not in CHANNELS:
            continue
        stamp = datetime.fromtimestamp(row["statDate"]["value"]/1000, BEIJING).date()
        if stamp != end or str(row["itemId"]["value"]) != item_id:
            raise ValueError("流量数据的商品或截止日期不符")
        for col, key in zip(CHANNELS[name], METRICS):
            if col in cells:
                raise ValueError("同一来源出现多次")
            value = (row.get(key) or {}).get("value")
            if type(value) is int and value >= 0:
                cells[col] = value
    return cells


def traffic(page, item_id, days, end, state):
    rows = state.request(f"近{days}天流量", lambda: query(
        page, FLOW, days, end, itemId=item_id, belong="all", pageSize=10, page=1,
        order="desc", orderBy="uv", device=2, indexCode=",".join(METRICS)))
    return parse_flow(rows, item_id, end)
