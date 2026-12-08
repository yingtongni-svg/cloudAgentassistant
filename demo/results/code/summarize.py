#!/usr/bin/env python3
"""Summarize CSV revenue by region and print the totals from high to low.

Standard library only. Usage:

    python3 summarize.py <csv-path> [--top N] [--json]

The CSV must have a header row containing a ``region`` column and a
``revenue`` column (names are matched case-insensitively). Every other
column is ignored.  ``--json`` switches the output from the aligned
table to a JSON document.
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path

EXIT_OK = 0
EXIT_DATA_ERROR = 1
EXIT_USAGE_ERROR = 2

REQUIRED_COLUMNS = ("region", "revenue")
CURRENCY_SYMBOLS = "$€£¥￥"
CENTS = Decimal("0.01")


class DataError(Exception):
    """Raised when the input file cannot be interpreted as revenue data."""


def positive_int(value: str) -> int:
    """argparse type: a strictly positive integer."""
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError(f"invalid int value: {value!r}") from None
    if number <= 0:
        raise argparse.ArgumentTypeError(
            f"value must be a positive integer, got {number}"
        )
    return number


def parse_revenue(raw: str, row_number: int) -> Decimal:
    """Parse a revenue cell into a Decimal, tolerating currency decoration."""
    text = (raw or "").strip()
    if not text:
        raise DataError(f"row {row_number}: column 'revenue' is empty")

    for symbol in CURRENCY_SYMBOLS:
        text = text.replace(symbol, "")
    if text.startswith("(") and text.endswith(")"):
        text = "-" + text[1:-1]

    try:
        return Decimal(text)
    except InvalidOperation:
        pass

    # Fall back to a value that carries thousand separators, e.g. "1,234.56".
    stripped = text.replace(",", "").replace(" ", "")
    try:
        return Decimal(stripped)
    except InvalidOperation:
        raise DataError(
            f"row {row_number}: cannot parse revenue {raw!r} as a number"
        ) from None


def read_rows(csv_path: Path) -> list[tuple[str, Decimal]]:
    """Return (region, revenue) pairs aggregated from the CSV file."""
    try:
        handle = csv_path.open("r", encoding="utf-8-sig", newline="")
    except FileNotFoundError:
        raise DataError(f"file not found: {csv_path}") from None
    except OSError as exc:
        raise DataError(f"cannot read {csv_path}: {exc}") from None

    with handle:
        reader = csv.DictReader(handle)
        headers = reader.fieldnames
        if not headers:
            raise DataError(f"{csv_path}: file is empty (no header row)")

        index = {}
        for header in headers:
            key = (header or "").strip().lower()
            index.setdefault(key, header)

        missing = [name for name in REQUIRED_COLUMNS if name not in index]
        if missing:
            found = ", ".join(repr(h) for h in headers if h)
            raise DataError(
                f"{csv_path}: missing required column(s): "
                f"{', '.join(missing)} (header found: {found})"
            )

        region_key = index["region"]
        revenue_key = index["revenue"]

        totals: dict[str, Decimal] = {}
        for row_number, row in enumerate(reader, start=2):
            raw_region = row.get(region_key)
            if raw_region is None:
                raise DataError(
                    f"row {row_number}: column {region_key!r} is missing from the row"
                )
            region = raw_region.strip()
            if not region:
                raise DataError(f"row {row_number}: column 'region' is empty")

            raw_revenue = row.get(revenue_key)
            if raw_revenue is None:
                raise DataError(
                    f"row {row_number}: column {revenue_key!r} is missing from the row"
                )
            amount = parse_revenue(raw_revenue, row_number)
            totals[region] = totals.get(region, Decimal("0")) + amount

    return sorted(totals.items(), key=lambda item: (-item[1], item[0]))


def format_amount(amount: Decimal) -> str:
    return str(amount.quantize(CENTS, rounding=ROUND_HALF_UP))


def render_table(rows: list[tuple[str, Decimal]]) -> str:
    """Render an aligned two column table (region / revenue)."""
    headers = ("region", "revenue")
    body = [(region, format_amount(amount)) for region, amount in rows]

    region_width = max(len(headers[0]), *(len(row[0]) for row in body)) if body else len(headers[0])
    revenue_width = max(len(headers[1]), *(len(row[1]) for row in body)) if body else len(headers[1])

    lines = [
        f"{headers[0].ljust(region_width)}  {headers[1].rjust(revenue_width)}",
        f"{'-' * region_width}  {'-' * revenue_width}",
    ]
    for region, amount in body:
        lines.append(f"{region.ljust(region_width)}  {amount.rjust(revenue_width)}")
    return "\n".join(lines)


def build_json_payload(
    rows: list[tuple[str, Decimal]], shown: list[tuple[str, Decimal]]
) -> dict:
    """Build the JSON document describing the shown regions."""
    return {
        "total_regions": len(rows),
        "shown_regions": len(shown),
        "regions": [
            {"region": region, "revenue": float(amount)}
            for region, amount in shown
        ],
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="summarize.py",
        description="Aggregate CSV revenue by region, highest revenue first.",
        epilog="Exit codes: 0 success, 1 data error, 2 usage error.",
    )
    parser.add_argument("csv_path", metavar="CSV", help="path to the revenue CSV file")
    parser.add_argument(
        "--top",
        type=positive_int,
        metavar="N",
        help="only show the N highest-revenue regions",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="as_json",
        help="print the summary as JSON instead of an aligned table",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        rows = read_rows(Path(args.csv_path))
    except DataError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return EXIT_DATA_ERROR

    if not rows:
        print("error: no data rows found in the CSV file", file=sys.stderr)
        return EXIT_DATA_ERROR

    shown = rows if args.top is None else rows[: args.top]
    if args.as_json:
        print(json.dumps(build_json_payload(rows, shown), indent=2, ensure_ascii=False))
    else:
        print(render_table(shown))

    if args.top is not None and len(shown) < len(rows):
        print(
            f"note: showing top {len(shown)} of {len(rows)} regions",
            file=sys.stderr,
        )
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
