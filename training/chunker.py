"""推理侧句界与 token 预算分块（predict.py 用）。

训练数据的 chunks 已经在 jsonl 里预算好了，这里只在**推理新文本**时用。
目标：把整页正文按句界 + bge-m3 token 预算（≤budget，留余量给 <s></s>）切成块，
每块单独 encode 后 mean-pool。共同句界/贪心不变量由 contracts/label-contract.json 验证；\n超长单句使用 tokenizer-aware 二分，和 TypeScript 的字符安全切分策略有意不同。
"""
from __future__ import annotations
import re

# 句界规则由跨语言 fixture 锁定：
#   换行 / CJK 。！？ 之后；或 ASCII .!? 之后且后接空白（避免切 3.14 / v1.2）。
_SPLIT_RE = re.compile(r"(?<=[\n。！？])|(?<=[.!?])(?=\s)")


def split_units(text: str) -> list[str]:
    if not text:
        return []
    return [u for u in _SPLIT_RE.split(text) if u]


def _token_len(tokenizer, s: str) -> int:
    """不带 special 的 token 数（special 由模型 encode 时加，预算留余量）。"""
    return len(tokenizer.encode(s, add_special_tokens=False))


def _hard_split(tokenizer, unit: str, budget: int) -> list[str]:
    """单个 unit 自身超预算：按字符二分切成每片 ≤budget token，且 ''.join==unit。"""
    if _token_len(tokenizer, unit) <= budget:
        return [unit]
    pieces: list[str] = []
    i, n = 0, len(unit)
    while i < n:
        # 二分找最大 j，使 unit[i:j] token 数 ≤ budget
        lo, hi, best = i + 1, n, i + 1
        while lo <= hi:
            mid = (lo + hi) // 2
            if _token_len(tokenizer, unit[i:mid]) <= budget:
                best = mid
                lo = mid + 1
            else:
                hi = mid - 1
        pieces.append(unit[i:best])
        i = best
    return pieces


def chunk_text(text: str, tokenizer, budget: int = 8000) -> list[str]:
    """整页正文 → 句界 + token 预算贪心打包；超长单句按 Python 策略硬切。"""
    if not text:
        return []
    units = split_units(text)
    if not units:
        return [text]
    lens = [_token_len(tokenizer, u) for u in units]
    chunks: list[str] = []
    cur: list[str] = []
    cur_len = 0
    for u, ul in zip(units, lens):
        if ul > budget:                       # 单句就超预算
            if cur:
                chunks.append("".join(cur))
                cur, cur_len = [], 0
            chunks.extend(_hard_split(tokenizer, u, budget))
            continue
        if cur and cur_len + ul > budget:     # 加上这句会超 → 封块
            chunks.append("".join(cur))
            cur, cur_len = [u], ul
        else:
            cur.append(u)
            cur_len += ul
    if cur:
        chunks.append("".join(cur))
    return chunks or [text]
