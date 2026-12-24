"""读取六张新品表，只补已到期且确实为空的流量输入格。"""
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from io import BytesIO
import os
from pathlib import Path
import posixpath
import re
import subprocess
import sys
import tempfile
from zipfile import ZipFile

from xml.etree import ElementTree as xml
from xml.dom import minidom
from openpyxl import load_workbook
from openpyxl.utils import column_index_from_string as index

from remind import BEIJING, MILESTONES, REMINDER_DELAY_DAYS
from sycm import CHANNELS

DEFAULT_BOOK = Path(r"\\GONGXIANG\共享文件\谭\淘宝新品数据.xlsx" if os.name == "nt"
                    else "/Volumes/共享文件/谭/淘宝新品数据.xlsx")
# 以各张表各自的应处理日为准，跨日重跑也不能把启用前的漏填行带回来。
FIRST_DUE_DAY = date(2026, 12, 24)
COLUMNS = "".join(CHANNELS.values())
FIELDS = ["收藏数", "收藏率", "加购数", "加购率", "支付件数", "转化率"]
HEADER = ["货号", "名称", "上架时间"]
for channel in ("手淘搜索", "手淘推荐", "内容推广", "合计"):
    HEADER.extend([channel, *FIELDS])


@dataclass(frozen=True)
class Target:
    sheet: str
    row: int
    code: str
    name: str
    listed: date
    days: int
    blanks: str


def sheets(book):
    result = {}
    for sheet in book:
        match = re.fullmatch(r"(裤子|上衣|鞋子)[（(](7|15)天[）)]", sheet.title.replace(" ", ""))
        if match:
            key = (match[1], int(match[2]))
            if key in result or [c.value for c in sheet[1][:31]] != HEADER:
                raise ValueError(f"{sheet.title} 表头异常或重名")
            result[key] = sheet
    if len(result) != 6:
        raise ValueError("未找到完整的 7 天和 15 天工作表")
    return result


def resolve_identity(sheet, row, source):
    # WPS 的 15 天页用跨表引用，不能假设两表行号相同，也不能依赖旧缓存。
    values = []
    source_row = None
    for col in "ABC":
        cell = sheet[f"{col}{row}"]
        if cell.data_type == "f":
            ref = re.fullmatch(r"='?([^'!]+)'?!\$?" + col + r"\$?(\d+)", cell.value)
            if not ref or ref[1] != source.title:
                return None
            if source_row is not None and source_row != ref[2]:
                return None
            source_row = ref[2]
            cell = source[f"{col}{source_row}"]
        if cell.data_type in ("e", "f") or not cell.value:
            return None
        values.append(cell.value)
    code, name, listed = values
    if isinstance(listed, datetime):
        listed = listed.date()
    if not isinstance(listed, date):
        return None
    return str(code).strip(), str(name).strip(), listed


def targets(book, today):
    tabs = sheets(book)
    for (category, age), sheet in tabs.items():
        for n in range(3, sheet.max_row + 1):
            identity = resolve_identity(sheet, n, tabs[category, 7])
            if not identity or age not in MILESTONES:
                continue
            code, name, listed = identity
            due = listed + timedelta(days=age + REMINDER_DELAY_DAYS)
            if not code or not name or not FIRST_DUE_DAY <= due <= today:
                continue
            cells = [sheet[f"{col}{n}"] for col in COLUMNS]
            if any(cell.data_type in ("e", "s") and cell.value is not None for cell in cells):
                continue  # “已售完”等人工标记
            blanks = "".join(c.column_letter for c in cells if c.value is None)
            if blanks:
                yield Target(sheet.title, n, code, name, listed, 7 if age == 7 else 30, blanks)


def sheet_paths(archive):
    rels = xml.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
    paths = {rel.get("Id"): posixpath.normpath(posixpath.join("xl", rel.get("Target"))).lstrip("/")
             for rel in rels}
    book = xml.fromstring(archive.read("xl/workbook.xml"))
    rid = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
    return {sheet.get("name"): paths[sheet.get(rid)] for sheet in book.findall(".//{*}sheet")}


def child_element(parent, tag):
    name = f"{parent.prefix}:{tag}" if parent.prefix else tag
    return parent.ownerDocument.createElementNS(parent.namespaceURI, name)


def set_value(cell, value):
    v = next(iter(cell.getElementsByTagNameNS(cell.namespaceURI, "v")), None)
    if v is None:
        v = cell.appendChild(child_element(cell, "v"))
    while v.firstChild:
        v.removeChild(v.firstChild)
    cell.setAttribute("t", "e" if isinstance(value, str) else "n")
    v.appendChild(cell.ownerDocument.createTextNode(str(value)))


def refresh_cache(sheet, row, cells, values):
    # 仅刷新已识别的行内公式缓存，保留 WPS 共享公式定义与原有格式。
    for col in ("Y", "Z", "AB", "AD", "F", "H", "J", "M", "O", "Q", "T", "V", "X", "AA", "AC", "AE"):
        formula = sheet[f"{col}{row}"].value
        if not isinstance(formula, str) or not formula.startswith("="):
            continue
        parts = re.fullmatch(rf"=([A-Z]+){row}([+/])([A-Z]+){row}(?:\+([A-Z]+){row})?", formula)
        if not parts:
            continue
        args = [values.get(c) for c in (parts[1], parts[3], parts[4]) if c]
        if not all(type(v) in (int, float) for v in args):
            continue
        if parts[2] == "+":
            result = sum(args)
        else:
            result = args[0] / args[1] if args[1] else "#DIV/0!"
        values[col] = result
        set_value(cells[col], result)


def patch_sheet(raw, sheet, changes):
    # 使用内置 DOM 保留 WPS 扩展命名空间及共享公式，双端运行时无需 lxml。
    doc = minidom.parseString(raw)
    ns = doc.documentElement.namespaceURI
    rows = {int(r.getAttribute("r")): r for r in doc.getElementsByTagNameNS(ns, "row")}
    for n, update in changes.items():
        row = rows[n]
        cells = {c.getAttribute("r").rstrip("0123456789"): c for c in row.getElementsByTagNameNS(ns, "c")}
        values = {c.column_letter: c.value for c in sheet[n]}
        for col, value in update.items():
            if col not in COLUMNS or values.get(col) is not None or type(value) is not int or value < 0:
                raise ValueError(f"拒绝写入 {sheet.title} {col}{n}")
            cell = cells.get(col)
            if cell is None:
                cell = child_element(row, "c")
                cell.setAttribute("r", f"{col}{n}")
                for previous in range(n-1, 2, -1):
                    template = sheet[f"{col}{previous}"]
                    if template.has_style:
                        cell.setAttribute("s", str(template.style_id))
                        break
                right = min((k for k in cells if index(k) > index(col)), key=index, default=None)
                row.insertBefore(cell, cells.get(right))
                cells[col] = cell
            if cell.hasChildNodes():
                raise ValueError(f"非空单元格 {col}{n}")
            set_value(cell, value)
            values[col] = value
        refresh_cache(sheet, n, cells, values)
    result = doc.toxml(encoding="UTF-8", standalone=True)
    doc.unlink()
    return result


def patch(original, book, edits):
    output = BytesIO()
    with ZipFile(BytesIO(original)) as src, ZipFile(output, "w") as dst:
        paths = sheet_paths(src)
        selected = {paths[name]: name for name in edits}
        for info in src.infolist():
            raw = src.read(info)
            name = selected.get(info.filename)
            if name:
                raw = patch_sheet(raw, book[name], edits[name])
            dst.writestr(info, raw)
    data = output.getvalue()
    check = load_workbook(BytesIO(data))
    for sheet in book:
        updated = check[sheet.title]
        for row in sheet:
            for cell in row:
                expected = edits.get(sheet.title, {}).get(cell.row, {}).get(cell.column_letter, cell.value)
                if updated[cell.coordinate].value != expected:
                    raise ValueError(f"回读校验失败 {sheet.title} {cell.coordinate}")
    return data


def write_back(path, original, data, folder):
    if sys.platform == "darwin" and subprocess.run(
            ["/usr/sbin/lsof", "-t", str(path)], capture_output=True).stdout.strip():
        raise RuntimeError("请先保存并关闭 WPS 中的淘宝新品数据，再重试写回")
    lock = path.with_name("~$" + path.name)
    if lock.exists() and lock.stat().st_mtime >= path.stat().st_mtime:
        raise RuntimeError("共享表存在编辑锁，请确认其他人已关闭文件")
    backup = folder / f"写前备份-{datetime.now(BEIJING):%Y%m%d-%H%M%S-%f}.xlsx"
    backup.write_bytes(original)
    print("备份", backup)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".traffic-", suffix=".xlsx", delete=False) as f:
        temp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            f.close()
            if temp.read_bytes() != data or path.read_bytes() != original:
                raise RuntimeError("共享表已变动或暂存校验失败，未替换原表")
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)
    if path.read_bytes() != data:
        raise RuntimeError("共享表写后回读不一致，请检查备份和共享表")
