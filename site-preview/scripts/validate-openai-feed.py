"""Validate the store's complete ChatGPT discovery feed before transferring it."""
import gzip
import json
from decimal import Decimal
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

REQUIRED_TEXT = (
    "item_id", "title", "description", "url", "brand", "seller_name",
    "image_url", "price", "availability", "store_country",
)
SUPPORTED_MARKETS = {"US", "CA", "MX"}
AVAILABILITY = {"in_stock", "out_of_stock", "pre_order", "backorder", "unknown"}
USD_PRICE = re.compile(r"([0-9]+\.[0-9]{2}) USD")


def validate(path):
    ids = set()
    with gzip.open(path, "rt", encoding="utf-8") as rows:
        for line_number, line in enumerate(rows, start=1):
            try:
                row = json.loads(line)
            except json.JSONDecodeError as error:
                raise ValueError(f"Row {line_number}: invalid JSON") from error
            if not isinstance(row, dict):
                raise ValueError(f"Row {line_number}: expected a product object")
            missing = [name for name in REQUIRED_TEXT
                       if not isinstance(row.get(name), str) or not row[name].strip()]
            countries = row.get("target_countries")
            if not isinstance(countries, list) or not countries:
                missing.append("target_countries")
            if missing:
                raise ValueError(f"Row {line_number}: missing {', '.join(missing)}")
            if (row["store_country"] not in SUPPORTED_MARKETS or
                    any(not isinstance(c, str) or c not in SUPPORTED_MARKETS for c in countries)):
                raise ValueError(f"Row {line_number}: invalid store or destination country")
            if row["item_id"] in ids:
                raise ValueError(f"Row {line_number}: repeated item_id")
            ids.add(row["item_id"])
            if row["availability"] not in AVAILABILITY:
                raise ValueError(f"Row {line_number}: invalid availability")
            amount = USD_PRICE.fullmatch(row["price"])
            if not amount or Decimal(amount.group(1)) <= 0:
                raise ValueError(f"Row {line_number}: expected a positive regular price in USD")
            for field in ("url", "image_url"):
                location = urlsplit(row[field])
                if location.scheme != "https" or not location.hostname:
                    raise ValueError(f"Row {line_number}: invalid {field}")
    if not ids:
        raise ValueError("The feed contains no products")
    return len(ids)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: python3 validate-openai-feed.py <feed.jsonl.gz>")
    try:
        count = validate(Path(sys.argv[1]))
    except (OSError, ValueError, EOFError) as error:
        sys.exit(str(error))
    print(f"Validated {count} unique product records.")
