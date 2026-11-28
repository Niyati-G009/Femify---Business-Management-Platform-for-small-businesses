"""
FEMIFY BUSINESS PLATFORM — BACKEND
===================================
Flask API server that sits between the frontend and:
  - Supabase (Postgres) for all data
  - Clerk for authentication
  - OpenAI for the AI Assistant chatbot

Run locally:
    pip install -r requirements.txt
    cp .env.example .env
    python app.py
Then open http://localhost:5000
"""   

import os
import io
import re
import json
import uuid
import hashlib
import traceback
from datetime import datetime, date, timedelta
from functools import wraps

import requests
import pandas as pd
from flask import Flask, request, jsonify, g, send_from_directory
from flask_cors import CORS
from dotenv import load_dotenv
from supabase import create_client, Client

# ----------------------------------------------------------------------------
# PATHS
# ----------------------------------------------------------------------------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
FRONTEND_DIR = os.path.join(BASE_DIR, "frontend")
if not os.path.isdir(FRONTEND_DIR):
    FRONTEND_DIR = BASE_DIR  # fallback: frontend files sit next to app.py

# ----------------------------------------------------------------------------
# CONFIG
# ----------------------------------------------------------------------------
load_dotenv()

SUPABASE_URL = os.environ.get("SUPABASE_URL")
SUPABASE_SERVICE_ROLE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
CLERK_SECRET_KEY = os.environ.get("CLERK_SECRET_KEY")
CLERK_PUBLISHABLE_KEY = os.environ.get("CLERK_PUBLISHABLE_KEY", "")
CLERK_JWKS_URL = os.environ.get("CLERK_JWKS_URL")
CLERK_ISSUER = os.environ.get("CLERK_ISSUER")
CLERK_AUTHORIZED_PARTIES = {
    origin.strip() for origin in os.environ.get("CLERK_AUTHORIZED_PARTIES", "").split(",")
    if origin.strip()
}
GROQ_API_KEY = os.environ.get("GROQ_API_KEY")
GROQ_MODEL = os.environ.get("GROQ_MODEL", "llama-3.3-70b-versatile")
DEMO_BUSINESS_ID = os.environ.get("DEMO_BUSINESS_ID", "11111111-1111-1111-1111-111111111111")

supabase: Client | None = None
_supabase_init_error = None

if not SUPABASE_URL or not SUPABASE_SERVICE_ROLE_KEY:
    _supabase_init_error = (
        "SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set in .env — "
        "the server will start, but every data endpoint will fail until this is fixed."
    )
    print(f"[WARN] {_supabase_init_error}")
else:
    try:
        supabase = create_client(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
    except Exception as e:
        _supabase_init_error = f"Could not create Supabase client: {e}"
        print(f"[WARN] {_supabase_init_error}")


def require_supabase():
    if supabase is None:
        raise ApiError(_supabase_init_error or "Supabase is not configured", 500)


app = Flask(__name__, static_folder=FRONTEND_DIR, static_url_path="")

_allowed_origins = [o.strip() for o in os.environ.get(
    "ALLOWED_ORIGINS", "http://localhost:5000,http://127.0.0.1:5000"
).split(",") if o.strip()]
CORS(app, supports_credentials=True, origins=_allowed_origins)


# ----------------------------------------------------------------------------
# CONFIG ENDPOINT (frontend can read Clerk publishable key from here)
# ----------------------------------------------------------------------------
@app.route("/api/config", methods=["GET"])
def get_config():
    return jsonify({
        "success": True,
        "data": {
            "clerkPublishableKey": CLERK_PUBLISHABLE_KEY,
        },
    })


# ----------------------------------------------------------------------------
# FRONTEND ROUTES
# ----------------------------------------------------------------------------
@app.route("/")
def serve_frontend_index():
    return send_from_directory(FRONTEND_DIR, "index.html")


@app.route("/<path:filename>")
def serve_frontend_asset(filename):
    full_path = os.path.join(FRONTEND_DIR, filename)
    if os.path.isfile(full_path):
        return send_from_directory(FRONTEND_DIR, filename)
    return send_from_directory(FRONTEND_DIR, "index.html")


# ----------------------------------------------------------------------------
# ERROR HELPERS
# ----------------------------------------------------------------------------
class ApiError(Exception):
    def __init__(self, message, status_code=400, details=None):
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.details = details


@app.errorhandler(ApiError)
def handle_api_error(err):
    payload = {"success": False, "error": err.message}
    if err.details:
        payload["details"] = err.details
    return jsonify(payload), err.status_code


@app.errorhandler(404)
def handle_404(err):
    return jsonify({"success": False, "error": "Endpoint not found"}), 404


@app.errorhandler(Exception)
def handle_unexpected(err):
    traceback.print_exc()
    return jsonify({"success": False, "error": "Internal server error", "details": str(err)}), 500


def ok(data=None, **extra):
    body = {"success": True}
    if data is not None:
        body["data"] = data
    body.update(extra)
    return jsonify(body)


# ----------------------------------------------------------------------------
# CLERK AUTH
# ----------------------------------------------------------------------------
_jwks_cache = {"keys": None, "fetched_at": None}


def _get_jwks():
    if not CLERK_JWKS_URL:
        return None
    if _jwks_cache["keys"] and _jwks_cache["fetched_at"] and \
            (datetime.utcnow() - _jwks_cache["fetched_at"]).seconds < 3600:
        return _jwks_cache["keys"]
    resp = requests.get(CLERK_JWKS_URL, timeout=5)
    resp.raise_for_status()
    _jwks_cache["keys"] = resp.json()
    _jwks_cache["fetched_at"] = datetime.utcnow()
    return _jwks_cache["keys"]


DEV_NO_CLERK = (
    os.environ.get("FLASK_ENV") == "development"
    and os.environ.get("ALLOW_INSECURE_DEV_AUTH", "false").lower() == "true"
    and not CLERK_SECRET_KEY
    and not CLERK_JWKS_URL
)


def verify_clerk_token(token, allow_dev_fallback=False):
    if not token:
        if allow_dev_fallback and DEV_NO_CLERK:
            return "dev-local-user"
        raise ApiError("Missing Authorization token", 401)

    try:
        import jwt
        from jwt import PyJWKClient

        if not CLERK_JWKS_URL:
            raise ApiError("Clerk JWKS URL is not configured", 500)

        jwk_client = PyJWKClient(CLERK_JWKS_URL, cache_keys=True)
        signing_key = jwk_client.get_signing_key_from_jwt(token)

        decode_options = {"verify_aud": False} if not CLERK_AUTHORIZED_PARTIES else {}

        decoded = jwt.decode(
            token,
            signing_key.key,
            algorithms=["RS256"],
            issuer=CLERK_ISSUER if CLERK_ISSUER else None,
            options=decode_options,
        )

        azp = decoded.get("azp")
        if CLERK_AUTHORIZED_PARTIES and azp and azp not in CLERK_AUTHORIZED_PARTIES:
            raise ApiError("Token was issued for an unauthorized origin", 401)

        if decoded.get("sts") == "pending" or not decoded.get("sub"):
            raise ApiError("Invalid or incomplete Clerk session", 401)

        return decoded["sub"]

    except ApiError:
        raise
    except Exception as e:
        print(f"[AUTH ERROR] JWT Verification Failed: {str(e)}")
        raise ApiError(f"Session validation failed: {str(e)}", 401)


def require_auth(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        require_supabase()
        auth_header = request.headers.get("Authorization", "")
        token = auth_header.replace("Bearer ", "").strip() if auth_header else None
        clerk_user_id = verify_clerk_token(token, allow_dev_fallback=True)
        g.clerk_user_id = clerk_user_id

        biz = supabase.table("business").select("*").eq("clerk_user_id", clerk_user_id).limit(1).execute()
        if not biz.data:
            raise ApiError("No business found for this account. Complete business setup first.", 404)
        g.business = biz.data[0]
        g.business_id = biz.data[0]["business_id"]
        return f(*args, **kwargs)
    return wrapper


def resolve_business_id():
    require_supabase()
    if request.args.get("demo") == "true":
        return DEMO_BUSINESS_ID
    auth_header = request.headers.get("Authorization", "")
    token = auth_header.replace("Bearer ", "").strip() if auth_header else None
    clerk_user_id = verify_clerk_token(token, allow_dev_fallback=True)
    biz = supabase.table("business").select("business_id").eq("clerk_user_id", clerk_user_id).limit(1).execute()
    if not biz.data:
        raise ApiError("No business found for this account. Complete business setup first.", 404)
    return biz.data[0]["business_id"]


# ----------------------------------------------------------------------------
# HEALTH
# ----------------------------------------------------------------------------
@app.route("/api/health", methods=["GET"])
def health():
    return ok({
        "status": "healthy",
        "time": datetime.utcnow().isoformat(),
        "supabase_configured": supabase is not None,
        "supabase_error": _supabase_init_error,
    })


# ----------------------------------------------------------------------------
# BUSINESS SETUP
# ----------------------------------------------------------------------------
@app.route("/api/business/setup", methods=["POST"])
def business_setup():
    require_supabase()
    auth_header = request.headers.get("Authorization", "")
    token = auth_header.replace("Bearer ", "").strip() if auth_header else None
    clerk_user_id = verify_clerk_token(token, allow_dev_fallback=True)

    body = request.get_json(force=True) or {}
    required = ["owner_name", "business_name", "email"]
    missing = [f for f in required if not body.get(f)]
    if missing:
        raise ApiError(f"Missing required fields: {', '.join(missing)}", 400)

    payload = {
        "clerk_user_id": clerk_user_id,
        "owner_name": body["owner_name"],
        "business_name": body["business_name"],
        "category": body.get("category"),
        "description": body.get("description"),
        "started_on": body.get("started_on"),
        "email": body["email"],
        "phone": body.get("phone"),
    }

    existing = supabase.table("business").select("business_id").eq("clerk_user_id", clerk_user_id).limit(1).execute()
    if existing.data:
        res = supabase.table("business").update(payload).eq("clerk_user_id", clerk_user_id).execute()
    else:
        res = supabase.table("business").insert(payload).execute()

    return ok(res.data[0] if res.data else payload)


@app.route("/api/business/profile", methods=["GET", "PUT"])
@require_auth
def business_profile():
    if request.method == "GET":
        return ok(g.business)

    body = request.get_json(force=True) or {}
    editable = {k: v for k, v in body.items()
                if k in ("owner_name", "business_name", "category", "description",
                         "started_on", "email", "phone")}
    res = supabase.table("business").update(editable).eq("business_id", g.business_id).execute()
    return ok(res.data[0] if res.data else editable)


# ----------------------------------------------------------------------------
# CSV / EXCEL IMPORT
# ----------------------------------------------------------------------------
COLUMN_SYNONYMS = {
    "customers": {
        "customer_name": ["customer name", "name", "client name", "full name",
                          "party", "buyer", "customer", "party name"],
        "phone": ["phone", "phone number", "mobile", "contact", "contact number",
                  "whatsapp", "cell", "phone no", "mobile no"],
        "email": ["email", "email address", "e-mail", "mail"],
        "city": ["city", "location", "town", "area", "place"],
        "customer_type": ["customer type", "type", "segment", "category"],
    },
    "products": {
        "product_name": ["product name", "name", "item", "title",
                         "particulars", "description", "item name", "product"],
        "category": ["category", "product category", "type", "group"],
        "cost_price": ["cost price", "cost", "purchase price", "buying price",
                       "cp", "unit cost", "buy price"],
        "selling_price": ["selling price", "price", "sale price", "mrp", "sp",
                          "rate", "unit price", "amount", "value", "selling rate"],
        "status": ["status", "availability", "active"],
    },
    "inventory": {
        "item_name": ["item name", "name", "product name", "item",
                      "material", "ingredient", "particulars"],
        "category": ["category", "type", "group"],
        "unit": ["unit", "uom", "measure", "unit of measure"],
        "quantity_available": ["quantity available", "quantity", "qty", "stock",
                               "stock qty", "on hand", "balance", "available",
                               "nos", "count", "pieces", "pcs"],
        "reorder_level": ["reorder level", "reorder point", "min stock",
                          "minimum", "reorder at", "min qty"],
    },
    "orders": {
        "customer_name": ["customer name", "customer", "client", "party",
                          "buyer", "name", "ordered by", "party name"],
        "phone": ["phone", "customer phone", "mobile", "contact", "whatsapp",
                  "phone no", "mobile no"],
        "order_date": ["order date", "date", "ordered on", "bill date",
                       "sale date", "invoice date"],
        "product_name": ["product", "product name", "item", "item name",
                         "particulars", "description"],
        "quantity": ["quantity", "qty", "nos", "count", "pieces", "pcs",
                     "number", "units"],
        "unit_price": ["unit price", "price", "rate", "mrp", "each",
                       "amount per unit", "selling price", "amount"],
        "payment_status": ["payment status", "payment", "paid status"],
        "order_status":   ["order status", "status", "delivery status", "dispatch status"],
        "delivery_date": ["delivery date", "delivery", "due date", "ship date",
                          "delivered on"],
        "special_instructions": ["special instructions", "notes", "instructions",
                                 "remarks", "comment", "message"],
    },
    "expenses": {
        "expense_name": ["expense name", "name", "description", "expense",
                         "particulars", "head"],
        "category": ["category", "expense category", "type", "head",
                     "expense type"],
        "amount": ["amount", "cost", "value", "total", "expense amount"],
        "expense_date": ["expense date", "date", "paid on", "spent on"],
        "payment_mode": ["payment mode", "mode", "paid via", "method",
                         "payment method"],
        "payment_status": ["payment status", "status", "paid"],
    },
}

REQUIRED_FIELDS = {
    "customers": ["customer_name"],
    "products": ["product_name", "selling_price"],
    "inventory": ["item_name", "quantity_available"],
    "orders": ["customer_name", "product_name", "quantity", "unit_price"],
    "expenses": ["expense_name", "amount"],
}

def _to_native(value):
    """Convert numpy/pandas scalars and NaN values into JSON-safe Python types."""
    if value is None:
        return None

    # 1. Catch any pandas/numpy NaN, NaT, etc. — anything that isn't equal to itself.
    try:
        if value != value:   # NaN is the only value where x != x is True
            return None
    except Exception:
        pass

    # 2. Turn numpy scalars (int64, float64, bool_) into plain Python.
    if hasattr(value, "item"):
        try:
            value = value.item()
        except Exception:
            pass

    # 3. If it's still a float and NaN/inf, null it out (JSON has no NaN).
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            return None

    return value


def _sanitize_row(mapped):
    """Apply _to_native to every value in a dict."""
    return {k: _to_native(v) for k, v in mapped.items()}

def _normalize(text):
    return re.sub(r"[^a-z0-9]", "", str(text).lower())


def map_columns(headers, data_type):
    synonyms = COLUMN_SYNONYMS.get(data_type, {})
    mapping = {}
    for header in headers:
        norm_header = _normalize(header)
        matched_field = None
        for field, alts in synonyms.items():
            candidates = [field] + alts
            if any(_normalize(c) == norm_header for c in candidates):
                matched_field = field
                break
        mapping[header] = matched_field
    return mapping


def validate_row(row, data_type):
    errors = []
    for field in REQUIRED_FIELDS.get(data_type, []):
        if row.get(field) in (None, "", "nan"):
            errors.append(f"Missing required field: {field}")

    numeric_fields = {
        "products": ["cost_price", "selling_price"],
        "inventory": ["quantity_available", "reorder_level"],
        "orders": ["quantity", "unit_price"],
        "expenses": ["amount"],
    }.get(data_type, [])
    for field in numeric_fields:
        val = row.get(field)
        if val not in (None, "", "nan"):
            try:
                float(val)
            except (ValueError, TypeError):
                errors.append(f"Invalid number in '{field}': {val!r}")
    return errors


def read_upload_file(file_storage):
    filename = file_storage.filename or ""
    raw = file_storage.read()
    if filename.lower().endswith((".xlsx", ".xls")):
        df = pd.read_excel(io.BytesIO(raw))
    else:
        df = pd.read_csv(io.BytesIO(raw))
    df = df.where(pd.notnull(df), None)
    return df


def _heuristic_data_type(headers):
    h = {_normalize(x) for x in headers}
    scores = {k: 0 for k in REQUIRED_FIELDS}
    for t, fields in COLUMN_SYNONYMS.items():
        for field, alts in fields.items():
            candidates = {_normalize(field), *(_normalize(a) for a in alts)}
            if h & candidates:
                scores[t] += 1
    if {"customername", "phone"} <= h or "customeremail" in h:
        scores["customers"] += 4
    if "sellingprice" in h or ("productname" in h and "costprice" in h):
        scores["products"] += 4
    if "quantityavailable" in h or "stock" in h:
        scores["inventory"] += 4
    if "orderdate" in h and ("quantity" in h or "qty" in h):
        scores["orders"] += 4
    if "expensename" in h or ("amount" in h and "expensedate" in h):
        scores["expenses"] += 4
    return max(scores, key=scores.get) if max(scores.values()) else "customers"

def _ai_classify_data_type(headers, sample_rows):
    fallback = _heuristic_data_type(headers)
    if not GROQ_API_KEY:
        return fallback
    try:
        from openai import OpenAI
        client = OpenAI(
            api_key=GROQ_API_KEY,
            base_url="https://api.groq.com/openai/v1",
        )
        prompt = {
            "allowed_types": list(REQUIRED_FIELDS.keys()),
            "columns": [str(h) for h in headers],
            "sample_rows": sample_rows[:5],
            "instruction": (
                'Classify this business data into exactly one allowed type. '
                'Return JSON only: {"data_type": "customers|products|inventory|orders|expenses"}.'
            ),
        }
        response = client.chat.completions.create(
            model=GROQ_MODEL,
            messages=[{"role": "user", "content": json.dumps(prompt, default=str)}],
            temperature=0.0,
        )
        text = (response.choices[0].message.content or "").strip()
        match = re.search(
            r'"data_type"\s*:\s*"(customers|products|inventory|orders|expenses)"',
            text,
        )
        return match.group(1) if match else fallback
    except Exception as e:
        print(f"[AI IMPORT] classification fallback: {e}")
        return fallback

def _prepare_import_rows(df, data_type, business_id):
    mapping = map_columns(list(df.columns), data_type)
    unmapped_headers = [h for h, f in mapping.items() if f is None]
    existing_phones, existing_names = set(), set()
    if data_type == "customers":
        existing = supabase.table("customers").select("phone").eq("business_id", business_id).execute()
        existing_phones = {r["phone"] for r in existing.data if r.get("phone")}
    elif data_type == "products":
        existing = supabase.table("products").select("product_name").eq("business_id", business_id).execute()
        existing_names = {r["product_name"].strip().lower() for r in existing.data if r.get("product_name")}
    valid_rows, invalid_rows, duplicate_rows = [], [], []
    seen_in_file = set()
    for i, raw_row in enumerate(df.to_dict(orient="records")):
        mapped = _sanitize_row({mapping[h]: v for h, v in raw_row.items() if mapping.get(h)})
        row_num = i + 2
        errors = validate_row(mapped, data_type)
        if errors:
            invalid_rows.append({"row": row_num, "data": mapped, "errors": errors})
            continue
        if data_type == "customers":
            dup_key = mapped.get("phone")
            is_dup = bool(dup_key and (dup_key in existing_phones or dup_key in seen_in_file))
        elif data_type == "products":
            dup_key = str(mapped.get("product_name", "")).strip().lower()
            is_dup = bool(dup_key and (dup_key in existing_names or dup_key in seen_in_file))
        else:
            dup_key, is_dup = None, False
        if is_dup:
            duplicate_rows.append({"row": row_num, "data": mapped, "reason": f"Duplicate on {dup_key}"})
            continue
        if dup_key:
            seen_in_file.add(dup_key)
        valid_rows.append({"row": row_num, "data": mapped})
    return {
        "data_type": data_type,
        "total_rows": len(df),
        "unmapped_columns": unmapped_headers,
        "valid_rows": valid_rows,
        "invalid_rows": invalid_rows,
        "duplicate_rows": duplicate_rows,
        "summary": {
            "valid": len(valid_rows),
            "invalid": len(invalid_rows),
            "duplicate": len(duplicate_rows),
        },
    }


@app.route("/api/upload/analyze", methods=["POST"])
@require_auth
def upload_analyze():
    files = request.files.getlist("files")
    if not files:
        raise ApiError("No files uploaded", 400)

    analyzed = []

    for storage in files:
        raw_name = storage.filename or ""
        if not raw_name or not re.search(r"\.(csv|xlsx|xls)$", raw_name, re.I):
            continue

        # Filename may arrive as "slot::realname.csv" — parse the hint.
        slot_hint = None
        display_name = raw_name
        if "::" in raw_name:
            slot_hint, display_name = raw_name.split("::", 1)

        # Pandas still needs a proper filename for extension detection.
        storage.filename = display_name

        try:
            df = read_upload_file(storage)
        except Exception as e:
            print(f"[IMPORT] failed to read {display_name}: {e}")
            continue

        if df.empty:
            continue

        sample = df.head(5).to_dict(orient="records")

        # If the user dropped this file in a specific slot, bias the classifier.
        if slot_hint == "sales":
            data_type = _ai_classify_data_type(list(df.columns), sample)
            if data_type not in ("orders",):
                # User put it in the sales zone; trust that unless it's clearly wrong.
                heuristic = _heuristic_data_type(list(df.columns))
                data_type = "orders" if heuristic == "orders" else data_type
        elif slot_hint == "products":
            data_type = "products"
        elif slot_hint == "expenses":
            data_type = "expenses"
        else:
            data_type = _ai_classify_data_type(list(df.columns), sample)

        prepared = _prepare_import_rows(df, data_type, g.business_id)
        prepared["filename"] = display_name
        prepared["slot"] = slot_hint or "auto"
        analyzed.append(prepared)

    if not analyzed:
        raise ApiError("None of the uploaded files contained readable data", 400)

    # Enforce a canonical order in the preview: sales first, then products, then expenses.
    slot_order = {"sales": 0, "products": 1, "expenses": 2, "auto": 3}
    analyzed.sort(key=lambda x: slot_order.get(x.get("slot", "auto"), 9))

    return ok({
        "files": analyzed,
        "summary": {
            "valid": sum(x["summary"]["valid"] for x in analyzed),
            "invalid": sum(x["summary"]["invalid"] for x in analyzed),
            "duplicate": sum(x["summary"]["duplicate"] for x in analyzed),
        },
    })


def _parse_date_iso(val):
    if not val:
        return None
    s = str(val).strip()
    if not s or s.lower() == "nan":
        return None
    for fmt in ("%Y-%m-%d", "%d-%m-%Y", "%d/%m/%Y", "%Y/%m/%d"):
        try:
            return datetime.strptime(s[:10], fmt).date().isoformat()
        except ValueError:
            continue
    parsed = pd.to_datetime(s, dayfirst=True, errors="coerce")
    return None if pd.isna(parsed) else parsed.date().isoformat()


def _insert_prepared_rows(data_type, rows, business_id):
    if not rows:
        return 0
    if data_type == "customers":
        payload = [
            {
                "business_id": business_id,
                "customer_name": r["data"]["customer_name"],
                "phone": r["data"].get("phone"),
                "email": r["data"].get("email"),
                "city": r["data"].get("city"),
                "customer_type": r["data"].get("customer_type") or "New",
            }
            for r in rows
        ]
        return len(supabase.table("customers").insert(payload).execute().data)
    if data_type == "products":
        payload = [
            {
                "business_id": business_id,
                "product_name": r["data"]["product_name"],
                "category": r["data"].get("category"),
                "cost_price": float(r["data"].get("cost_price") or 0),
                "selling_price": float(r["data"]["selling_price"]),
                "status": r["data"].get("status") or "Active",
            }
            for r in rows
        ]
        return len(supabase.table("products").insert(payload).execute().data)
    if data_type == "inventory":
        payload = [
            {
                "business_id": business_id,
                "item_name": r["data"]["item_name"],
                "category": r["data"].get("category"),
                "unit": r["data"].get("unit") or "pcs",
                "quantity_available": int(float(r["data"]["quantity_available"])),
                "reorder_level": int(float(r["data"].get("reorder_level") or 5)),
            }
            for r in rows
        ]
        return len(supabase.table("inventory").insert(payload).execute().data)
    if data_type == "expenses":
        payload = [
            {
                "business_id": business_id,
                "expense_name": r["data"]["expense_name"],
                "category": r["data"].get("category"),
                "amount": float(r["data"]["amount"]),
                "expense_date": _parse_date_iso(r["data"].get("expense_date")) or date.today().isoformat(),
                "payment_mode": r["data"].get("payment_mode") or "Cash",
                "payment_status": r["data"].get("payment_status") or "Paid",
            }
            for r in rows
        ]
        return len(supabase.table("expenses").insert(payload).execute().data)
    if data_type == "orders":
        VALID_PAYMENT = {"Paid", "Pending", "Refunded", "Failed"}
        VALID_ORDER = {"Processing", "Confirmed", "Shipped", "Delivered", "Cancelled"}

        inserted = 0
        for r in rows:
            d = r["data"]

            # --- Coerce payment_status to a value the DB will accept ---
            raw_payment = str(d.get("payment_status") or "").strip()
            if raw_payment in VALID_PAYMENT:
                payment_status = raw_payment
            elif raw_payment in VALID_ORDER:
                # User put an order status in the payment column — infer sensibly.
                payment_status = "Paid" if raw_payment in ("Delivered", "Shipped", "Confirmed") else "Pending"
            else:
                payment_status = "Pending"

            # --- Coerce order_status to a value the DB will accept ---
            raw_order = str(d.get("order_status") or "").strip()
            if raw_order in VALID_ORDER:
                order_status = raw_order
            elif raw_order in VALID_PAYMENT:
                # User put a payment status in the order column — infer sensibly.
                order_status = "Delivered" if raw_order == "Paid" else "Processing"
            else:
                order_status = "Processing"

            # --- Customer: find or create by phone (or name) ---
            cust_q = supabase.table("customers").select("customer_id").eq("business_id", business_id)
            cust_q = cust_q.eq("phone", str(d["phone"])) if d.get("phone") else cust_q.eq("customer_name", d["customer_name"])
            cust_res = cust_q.limit(1).execute()
            if cust_res.data:
                customer_id = cust_res.data[0]["customer_id"]
            else:
                new_cust = supabase.table("customers").insert({
                    "business_id": business_id,
                    "customer_name": str(d["customer_name"]),
                    "phone": str(d["phone"]) if d.get("phone") else None,
                    "customer_type": "New",
                }).execute()
                customer_id = new_cust.data[0]["customer_id"]

            # --- Product: find or create by name ---
            prod_res = supabase.table("products").select("product_id") \
                .eq("business_id", business_id).eq("product_name", str(d["product_name"])).limit(1).execute()
            if prod_res.data:
                product_id = prod_res.data[0]["product_id"]
            else:
                new_prod = supabase.table("products").insert({
                    "business_id": business_id,
                    "product_name": str(d["product_name"]),
                    "selling_price": float(d.get("unit_price") or 0),
                    "cost_price": float(d.get("cost_price") or d.get("cost") or 0),
                    "status": "Active",
                }).execute()
                product_id = new_prod.data[0]["product_id"]

            qty = float(d["quantity"])
            unit_price = float(d["unit_price"])

            # --- Insert order with sanitized values ---
            order_payload = {
                "business_id": business_id,
                "customer_id": customer_id,
                "order_date": _parse_date_iso(d.get("order_date")) or date.today().isoformat(),
                "delivery_date": _parse_date_iso(d.get("delivery_date")),
                "payment_status": payment_status,
                "order_status": order_status,
                "special_instructions": str(d["special_instructions"]) if d.get("special_instructions") else None,
                "total_amount": round(qty * unit_price, 2),
            }
            order_res = supabase.table("orders").insert(order_payload).execute()
            order_id = order_res.data[0]["order_id"]

            supabase.table("order_items").insert({
                "order_id": order_id,
                "product_id": product_id,
                "quantity": int(qty),
                "unit_price": unit_price,
            }).execute()

            inserted += 1
        return inserted
    return 0


INSERT_ORDER = ["customers", "products", "inventory", "expenses", "orders"]


@app.route("/api/upload/confirm-batch", methods=["POST"])
@require_auth
def upload_confirm_batch():
    body = request.get_json(force=True) or {}
    files = body.get("files") or []
    if not files:
        raise ApiError("No analyzed files to import", 400)

    # Force a dependency-safe insert order so orders always run after products/customers.
    files_sorted = sorted(
        files,
        key=lambda f: INSERT_ORDER.index(f.get("data_type"))
            if f.get("data_type") in INSERT_ORDER else 999,
    )

    inserted_by_type = {k: 0 for k in REQUIRED_FIELDS}
    skipped = {}

    for item in files_sorted:
        dt = item.get("data_type", "")
        try:
            n = _insert_prepared_rows(dt, item.get("valid_rows") or [], g.business_id)
            inserted_by_type[dt] = inserted_by_type.get(dt, 0) + n
        except Exception as e:
            # Don't kill the whole batch if one table hiccups.
            print(f"[IMPORT] {dt} insert failed: {e}")
            skipped[dt] = str(e)

    return ok({
        "inserted_by_type": inserted_by_type,
        "total_inserted": sum(inserted_by_type.values()),
        "skipped": skipped,
    })


@app.route("/api/upload/preview", methods=["POST"])
@require_auth
def upload_preview():
    data_type = request.form.get("data_type") or request.args.get("data_type")
    if data_type not in REQUIRED_FIELDS:
        raise ApiError(f"data_type must be one of {list(REQUIRED_FIELDS.keys())}", 400)
    if "file" not in request.files:
        raise ApiError("No file uploaded (expected form field 'file')", 400)
    df = read_upload_file(request.files["file"])
    if df.empty:
        raise ApiError("Uploaded file has no rows", 400)
    return ok(_prepare_import_rows(df, data_type, g.business_id))


@app.route("/api/upload/confirm", methods=["POST"])
@require_auth
def upload_confirm():
    body = request.get_json(force=True) or {}
    data_type = body.get("data_type")
    rows = body.get("rows", [])
    if data_type not in REQUIRED_FIELDS:
        raise ApiError(f"data_type must be one of {list(REQUIRED_FIELDS.keys())}", 400)
    if not rows:
        raise ApiError("No rows to import", 400)
    inserted = _insert_prepared_rows(data_type, rows, g.business_id)
    return ok({"inserted": inserted, "data_type": data_type})


# ----------------------------------------------------------------------------
# GENERIC CRUD FACTORY
# ----------------------------------------------------------------------------
RESOURCE_FIELDS = {
    "orders": {"customer_id", "items", "order_date", "delivery_date", "payment_status",
               "order_status", "special_instructions", "total_amount"},
    "customers": {"customer_name", "phone", "email", "city", "customer_type"},
    "products": {"product_name", "category", "cost_price", "selling_price", "status"},
    "inventory": {"product_id", "supplier_id", "item_name", "category", "unit",
                  "quantity_available", "reorder_level"},
    "expenses": {"expense_name", "category", "amount", "expense_date",
                 "payment_mode", "payment_status"},
    "suppliers": {"supplier_name", "contact_person", "phone", "email", "address"},
}
REFERENCE_FIELDS = {
    "orders": {"customer_id": ("customers", "customer_id")},
    "inventory": {
        "product_id": ("products", "product_id"),
        "supplier_id": ("suppliers", "supplier_id"),
    },
}


def _safe_resource_payload(resource, body):
    unknown = set(body) - RESOURCE_FIELDS[resource]
    if unknown:
        raise ApiError(f"Unsupported field(s): {', '.join(sorted(unknown))}", 400)
    return {key: value for key, value in body.items() if key in RESOURCE_FIELDS[resource]}


def _assert_owned_references(resource, body, business_id):
    for field, (table, pk) in REFERENCE_FIELDS.get(resource, {}).items():
        value = body.get(field)
        if value is None or value == "":
            continue
        res = supabase.table(table).select(pk).eq(pk, value).eq("business_id", business_id).limit(1).execute()
        if not res.data:
            raise ApiError(f"Invalid {field} for this business", 400)


def register_crud(resource, table, pk, skip_list=False):
    if not skip_list:
        @app.route(f"/api/{resource}", methods=["GET"], endpoint=f"list_{resource}")
        def list_items():
            business_id = resolve_business_id()
            select_fields = "*, customers(customer_name)" if resource == "orders" else "*"
            query = supabase.table(table).select(select_fields).eq("business_id", business_id)

            status_field = "order_status" if resource == "orders" else "status"
            if request.args.get("status") and status_field:
                query = query.eq(status_field, request.args["status"])
            if request.args.get("category"):
                query = query.eq("category", request.args["category"])
            if request.args.get("search"):
                search_col = {
                    "customers": "customer_name", "products": "product_name",
                    "inventory": "item_name", "expenses": "expense_name",
                }.get(resource)
                if search_col:
                    query = query.ilike(search_col, f"%{request.args['search']}%")

            limit = int(request.args.get("limit", 100))
            offset = int(request.args.get("offset", 0))
            if resource != "inventory":
                query = query.order("created_at", desc=True)
            else:
                query = query.order("updated_at", desc=True)
            res = query.range(offset, offset + limit - 1).execute()

            rows = res.data or []

            if resource == "orders" and rows:
                order_ids = [r["order_id"] for r in rows if r.get("order_id")]
                items_by_order = {}

                if order_ids:
                    items_res = supabase.table("order_items") \
                        .select("order_id, quantity, unit_price, subtotal, products(product_name, category)") \
                        .in_("order_id", order_ids).execute()

                    for it in items_res.data or []:
                        oid = it.get("order_id")
                        if not oid:
                            continue
                        prod = it.get("products") or {}
                        items_by_order.setdefault(oid, []).append({
                            "product_name": prod.get("product_name") or "Unknown item",
                            "category": prod.get("category"),
                            "quantity": it.get("quantity"),
                            "unit_price": it.get("unit_price"),
                            "subtotal": it.get("subtotal"),
                        })

                for r in rows:
                    r["items"] = items_by_order.get(r["order_id"], [])

            return ok(rows)

    @app.route(f"/api/{resource}", methods=["POST"], endpoint=f"create_{resource}")
    @require_auth
    def create_item():
        from flask import make_response

        raw_body = request.get_json(force=True) or {}
        product_id = raw_body.pop("product_id", None) if resource == "orders" else None
        raw_qty = raw_body.pop("quantity", 1) if resource == "orders" else 1
        try:
            quantity = max(1, int(float(raw_qty))) if raw_qty not in (None, "") else 1
        except (ValueError, TypeError):
            quantity = 1

        body = _safe_resource_payload(resource, raw_body)
        # Convert empty strings to None so Postgres DATE / FK / numeric columns don't error
        for k, v in list(body.items()):
            if v == "":
                body[k] = None

        _assert_owned_references(resource, body, g.business_id)

        prod_price = None
        if resource == "orders" and product_id:
            prod_res = supabase.table("products").select("product_id, selling_price") \
                .eq("product_id", product_id).eq("business_id", g.business_id).limit(1).execute()
            if not prod_res.data:
                raise ApiError("Invalid product_id for this business", 400)
            prod_price = float(prod_res.data[0].get("selling_price") or 0)

        body["business_id"] = g.business_id
        res = supabase.table(table).insert(body).execute()
        created = (res.data[0] if res.data else None) or body

        if resource == "orders" and product_id and created.get("order_id"):
            total_amt = float(body.get("total_amount") or 0)
            unit_price = round(total_amt / quantity, 2) if total_amt > 0 else (prod_price or 0.0)
            supabase.table("order_items").insert({
                "order_id": created["order_id"],
                "product_id": product_id,
                "quantity": quantity,
                "unit_price": unit_price,
            }).execute()

        return make_response(ok(created), 201)

    @app.route(f"/api/{resource}/<item_id>", methods=["PUT"], endpoint=f"update_{resource}")
    @require_auth
    def update_item(item_id):
        raw_body = request.get_json(force=True) or {}
        product_id = raw_body.pop("product_id", None) if resource == "orders" else None
        raw_qty = raw_body.pop("quantity", 1) if resource == "orders" else 1
        try:
            quantity = max(1, int(float(raw_qty))) if raw_qty not in (None, "") else 1
        except (ValueError, TypeError):
            quantity = 1

        body = _safe_resource_payload(resource, raw_body)
        for k, v in list(body.items()):
            if v == "":
                body[k] = None

        _assert_owned_references(resource, body, g.business_id)

        prod_price = None
        if resource == "orders" and product_id:
            prod_res = supabase.table("products").select("product_id, selling_price") \
                .eq("product_id", product_id).eq("business_id", g.business_id).limit(1).execute()
            if not prod_res.data:
                raise ApiError("Invalid product_id for this business", 400)
            prod_price = float(prod_res.data[0].get("selling_price") or 0)

        res = supabase.table(table).update(body).eq(pk, item_id).eq("business_id", g.business_id).execute()
        if not res.data:
            raise ApiError("Record not found", 404)
        updated = res.data[0]

        if resource == "orders" and product_id:
            total_amt = float(updated.get("total_amount") or 0)
            unit_price = round(total_amt / quantity, 2) if total_amt > 0 else (prod_price or 0.0)
            existing_items = supabase.table("order_items").select("order_item_id") \
                .eq("order_id", item_id).execute()
            if existing_items.data:
                first_id = existing_items.data[0]["order_item_id"]
                supabase.table("order_items").update({
                    "product_id": product_id,
                    "quantity": quantity,
                    "unit_price": unit_price,
                }).eq("order_item_id", first_id).execute()
            else:
                supabase.table("order_items").insert({
                    "order_id": item_id,
                    "product_id": product_id,
                    "quantity": quantity,
                    "unit_price": unit_price,
                }).execute()

        return ok(updated)
    
    @app.route(f"/api/{resource}/<item_id>", methods=["DELETE"], endpoint=f"delete_{resource}")
    @require_auth
    def delete_item(item_id):
        res = supabase.table(table).delete().eq(pk, item_id).eq("business_id", g.business_id).execute()
        return ok({"deleted": bool(res.data)})


register_crud("orders", "orders", "order_id")
register_crud("customers", "customers", "customer_id", skip_list=True)
register_crud("products", "products", "product_id")
register_crud("inventory", "inventory", "inventory_id")
register_crud("expenses", "expenses", "expense_id")
register_crud("suppliers", "suppliers", "supplier_id")

# ----------------------------------------------------------------------------
# CUSTOMERS — custom list endpoint that computes customer_type from orders
# ----------------------------------------------------------------------------
@app.route("/api/customers", methods=["GET"], endpoint="list_customers_custom")
def list_customers():
    """
    Fetch customers and derive their type from order history.

    Rules:
      - Loyal     : 3+ orders OR >= ₹5,000 lifetime spend
      - Returning : 2 orders
      - New       : 0-1 orders

    This overrides the generic list endpoint for customers (which was skipped
    with skip_list=True above).
    """
    business_id = resolve_business_id()

    # Fetch all customers for this business
    cust_res = supabase.table("customers").select("*").eq("business_id", business_id).execute()
    customers = cust_res.data or []

    # Fetch all orders for this business and aggregate per customer
    ord_res = supabase.table("orders").select("customer_id, total_amount, order_date") \
        .eq("business_id", business_id).execute()

    stats = {}
    for o in ord_res.data or []:
        cid = o.get("customer_id")
        if not cid:
            continue
        entry = stats.setdefault(cid, {"count": 0, "spent": 0.0, "last": None})
        entry["count"] += 1
        entry["spent"] += float(o.get("total_amount") or 0)
        d = o.get("order_date")
        if d and (entry["last"] is None or d > entry["last"]):
            entry["last"] = d

    # Classify each customer from order history
    for c in customers:
        s = stats.get(c["customer_id"], {"count": 0, "spent": 0.0, "last": None})

        if s["count"] >= 3 or s["spent"] >= 5000:
            c["customer_type"] = "Loyal"
        elif s["count"] >= 2:
            c["customer_type"] = "Returning"
        else:
            c["customer_type"] = "New"

        # Optionally also expose the computed stats inline for the frontend
        c["_order_count"] = s["count"]
        c["_total_spent"] = round(s["spent"], 2)
        c["_last_order"] = s["last"]

    # Respect a ?search= filter if provided
    search = request.args.get("search")
    if search:
        q = search.lower()
        customers = [c for c in customers if q in (c.get("customer_name") or "").lower()]

    # Sort newest first
    customers.sort(key=lambda c: c.get("created_at") or "", reverse=True)

    return ok(customers)

def _order_scoped_to_business(order_id, business_id):
    res = supabase.table("orders").select("order_id").eq("order_id", order_id) \
        .eq("business_id", business_id).limit(1).execute()
    if not res.data:
        raise ApiError("Order not found", 404)


@app.route("/api/orders/<order_id>/items", methods=["GET"])
def get_order_items(order_id):
    business_id = resolve_business_id()
    _order_scoped_to_business(order_id, business_id)
    res = supabase.table("order_items").select("*, products(product_name)").eq("order_id", order_id).execute()
    return ok(res.data)


@app.route("/api/orders/<order_id>/items", methods=["POST"])
@require_auth
def add_order_item(order_id):
    _order_scoped_to_business(order_id, g.business_id)
    body = request.get_json(force=True) or {}
    for field in ("product_id", "quantity", "unit_price"):
        if field not in body:
            raise ApiError(f"Missing field: {field}", 400)
    product = supabase.table("products").select("product_id").eq("product_id", body["product_id"]) \
        .eq("business_id", g.business_id).limit(1).execute()
    if not product.data:
        raise ApiError("Invalid product_id for this business", 400)
    res = supabase.table("order_items").insert({
        "order_id": order_id,
        "product_id": body["product_id"],
        "quantity": body["quantity"],
        "unit_price": body["unit_price"],
    }).execute()

    items = supabase.table("order_items").select("subtotal").eq("order_id", order_id).execute()
    total = sum(i["subtotal"] for i in items.data)
    supabase.table("orders").update({"total_amount": total}).eq("order_id", order_id).execute()
    return ok(res.data[0] if res.data else body), 201


# ----------------------------------------------------------------------------
# DASHBOARD + KPIS
# ----------------------------------------------------------------------------
KPI_VIEWS = {
    "today_sales": "kpi_today_sales",
    "week_sales": "kpi_week_sales",
    "month_sales": "kpi_month_sales",
    "new_orders": "kpi_new_orders",
    "total_revenue": "kpi_total_revenue",
    "total_profit": "kpi_total_profit",
    "total_orders": "kpi_total_orders",
    "total_customers": "kpi_total_customers",
    "avg_order_value": "kpi_avg_order_value",
    "low_stock_items": "kpi_low_stock_items",
}


def _dashboard_kpis(business_id):
    results = {}
    for key, view in KPI_VIEWS.items():
        try:
            res = supabase.table(view).select("*").eq("business_id", business_id).limit(1).execute()
            if res.data:
                row = res.data[0]
                value_col = [c for c in row.keys() if c != "business_id"][0]
                results[key] = row[value_col]
            else:
                results[key] = 0
        except Exception:
            results[key] = 0
    return results


def _order_ids_for_business(business_id):
    res = supabase.table("orders").select("order_id").eq("business_id", business_id).execute()
    return [r["order_id"] for r in res.data]


def _sales_overview(business_id, days):
    since = (date.today() - timedelta(days=days)).isoformat()
    res = supabase.table("orders").select("order_date, total_amount, order_status") \
        .eq("business_id", business_id).gte("order_date", since).execute()

    by_day = {}
    for row in res.data:
        if row["order_status"] == "Cancelled":
            continue
        by_day[row["order_date"]] = by_day.get(row["order_date"], 0) + float(row["total_amount"])
    return [{"date": d, "revenue": round(v, 2)} for d, v in sorted(by_day.items())]


def _top_products(business_id, limit):
    order_ids = _order_ids_for_business(business_id)
    agg = {}
    if order_ids:
        res = supabase.table("order_items").select("quantity, subtotal, products(product_name)") \
            .in_("order_id", order_ids).execute()
        for row in res.data:
            prod = row.get("products")
            if not prod:
                continue
            name = prod["product_name"]
            agg.setdefault(name, {"product_name": name, "units_sold": 0, "revenue": 0})
            agg[name]["units_sold"] += row["quantity"]
            agg[name]["revenue"] += float(row["subtotal"])
    return sorted(agg.values(), key=lambda r: r["revenue"], reverse=True)[:limit]


def _profit_by_category(business_id):
    order_ids = _order_ids_for_business(business_id)
    agg = {}
    if order_ids:
        res = supabase.table("order_items").select(
            "quantity, subtotal, products(category, cost_price)"
        ).in_("order_id", order_ids).execute()
        for row in res.data:
            prod = row.get("products")
            if not prod:
                continue
            cat = prod.get("category") or "Uncategorized"
            cost = float(prod.get("cost_price") or 0) * row["quantity"]
            profit = float(row["subtotal"]) - cost
            agg.setdefault(cat, 0)
            agg[cat] += profit
    return [{"category": k, "profit": round(v, 2)} for k, v in agg.items()]


@app.route("/api/dashboard/kpis", methods=["GET"])
def dashboard_kpis():
    return ok(_dashboard_kpis(resolve_business_id()))


@app.route("/api/dashboard/sales-overview", methods=["GET"])
def sales_overview():
    business_id = resolve_business_id()
    days = int(request.args.get("days", 30))
    return ok(_sales_overview(business_id, days))


@app.route("/api/dashboard/top-products", methods=["GET"])
def top_products():
    business_id = resolve_business_id()
    limit = int(request.args.get("limit", 5))
    return ok(_top_products(business_id, limit))


@app.route("/api/dashboard/profit-by-category", methods=["GET"])
def profit_by_category():
    business_id = resolve_business_id()
    return ok(_profit_by_category(business_id))


@app.route("/api/analytics/summary", methods=["GET"])
def analytics_summary():
    business_id = resolve_business_id()

    kpis = _dashboard_kpis(business_id)
    trend = _sales_overview(business_id, int(request.args.get("days", 30)))
    categories = _profit_by_category(business_id)
    top_prods = _top_products(business_id, int(request.args.get("limit", 5)))

    orders_res = supabase.table("orders").select("customer_id, total_amount, customers(customer_name)") \
        .eq("business_id", business_id).execute()
    cust_agg = {}
    for row in orders_res.data:
        cust = row.get("customers")
        name = cust["customer_name"] if cust else "Unknown"
        cust_agg.setdefault(name, 0)
        cust_agg[name] += float(row["total_amount"])
    top_customers = sorted(
        [{"customer_name": k, "total_spent": round(v, 2)} for k, v in cust_agg.items()],
        key=lambda r: r["total_spent"], reverse=True
    )[:5]

    exp_res = supabase.table("expenses").select("category, amount").eq("business_id", business_id).execute()
    exp_agg = {}
    for row in exp_res.data:
        cat = row.get("category") or "Other"
        exp_agg.setdefault(cat, 0)
        exp_agg[cat] += float(row["amount"])
    expense_breakdown = [{"category": k, "amount": round(v, 2)} for k, v in exp_agg.items()]

    total_expenses = sum(e["amount"] for e in expense_breakdown)
    net_profit = float(kpis.get("total_profit") or 0) - total_expenses

    return ok({
        "kpis": kpis,
        "revenue_trend": trend,
        "sales_by_category": categories,
        "top_products": top_prods,
        "top_customers": top_customers,
        "expense_breakdown": expense_breakdown,
        "gross_profit": kpis.get("total_profit", 0),
        "net_profit": round(net_profit, 2),
        "total_expenses": round(total_expenses, 2),
    })


# ----------------------------------------------------------------------------
# BUSINESS RECOMMENDATIONS
# ----------------------------------------------------------------------------
def _recommendation(rtype, severity, title, message, metric=None):
    return {"type": rtype, "severity": severity, "title": title, "message": message, "metric": metric}


def _generate_recommendations(business_id):
    recs = []

    inv_res = supabase.table("inventory").select("item_name, quantity_available, reorder_level, status") \
        .eq("business_id", business_id).in_("status", ["Low Stock", "Out of Stock"]).execute()
    if inv_res.data:
        out = [r["item_name"] for r in inv_res.data if r["status"] == "Out of Stock"]
        low = [r["item_name"] for r in inv_res.data if r["status"] == "Low Stock"]
        if out:
            names = ", ".join(out[:5]) + (f" and {len(out) - 5} more" if len(out) > 5 else "")
            recs.append(_recommendation(
                "low_stock", "warning", "Some items are out of stock",
                f"{names} {'is' if len(out) == 1 else 'are'} out of stock right now — you're likely losing sales on these. Reorder soon.",
                len(out),
            ))
        if low:
            names = ", ".join(low[:5]) + (f" and {len(low) - 5} more" if len(low) > 5 else "")
            recs.append(_recommendation(
                "low_stock", "warning", "Inventory running low",
                f"{names} {'is' if len(low) == 1 else 'are'} below your reorder level. Plan a restock before you run out.",
                len(low),
            ))
    else:
        recs.append(_recommendation("low_stock", "positive", "Inventory looks healthy",
                                     "Nothing is low or out of stock at the moment — nice work staying on top of restocking.", 0))

    order_ids = _order_ids_for_business(business_id)
    if order_ids:
        oi_res = supabase.table("order_items").select("quantity, subtotal, products(product_name, cost_price)") \
            .in_("order_id", order_ids).execute()
        perf = {}
        for row in oi_res.data:
            prod = row.get("products")
            if not prod:
                continue
            name = prod["product_name"]
            cost = float(prod.get("cost_price") or 0) * row["quantity"]
            profit = float(row["subtotal"]) - cost
            entry = perf.setdefault(name, {"revenue": 0.0, "profit": 0.0, "units": 0})
            entry["revenue"] += float(row["subtotal"])
            entry["profit"] += profit
            entry["units"] += row["quantity"]

        if perf:
            best = max(perf.items(), key=lambda kv: kv[1]["profit"])
            recs.append(_recommendation(
                "top_product", "positive", f'"{best[0]}" is your top earner',
                f'"{best[0]}" has brought in ₹{round(best[1]["profit"]):,} in profit across {best[1]["units"]} units sold. '
                f"Consider featuring it more, bundling it with other items, or making sure you never run out of stock for it.",
            ))
            worst = min(perf.items(), key=lambda kv: kv[1]["profit"])
            if worst[1]["profit"] < 0 or (worst[0] != best[0] and worst[1]["profit"] < best[1]["profit"] * 0.1):
                recs.append(_recommendation(
                    "slow_product", "opportunity", f'"{worst[0]}" is underperforming',
                    f'"{worst[0]}" has earned only ₹{round(worst[1]["profit"]):,} in profit so far. '
                    f"Consider a small price adjustment, a discount to clear stock, or checking if its cost price is too high.",
                ))

    cust_res = supabase.table("customers").select("customer_type").eq("business_id", business_id).execute()
    if cust_res.data:
        total_c = len(cust_res.data)
        returning = sum(1 for c in cust_res.data if c["customer_type"] in ("Returning", "Loyal"))
        pct_returning = round((returning / total_c) * 100) if total_c else 0
        if total_c >= 5 and pct_returning < 25:
            recs.append(_recommendation(
                "retention", "opportunity", "Most customers only buy once",
                f"Only {pct_returning}% of your {total_c} customers are marked Returning or Loyal. "
                f"A simple loyalty perk, a thank-you message after delivery, or a small discount on a second order "
                f"can turn more first-time buyers into repeat ones.",
                pct_returning,
            ))
        elif pct_returning >= 50:
            recs.append(_recommendation(
                "retention", "positive", "Strong repeat-customer base",
                f"{pct_returning}% of your customers are Returning or Loyal — that loyalty is valuable. "
                f"Keep them close with occasional perks or early access to new products.",
                pct_returning,
            ))

    exp_res = supabase.table("expenses").select("category, amount").eq("business_id", business_id).execute()
    if exp_res.data:
        total_exp = sum(float(e["amount"]) for e in exp_res.data)
        by_cat = {}
        for e in exp_res.data:
            cat = e.get("category") or "Other"
            by_cat[cat] = by_cat.get(cat, 0) + float(e["amount"])
        if total_exp > 0:
            top_cat, top_amt = max(by_cat.items(), key=lambda kv: kv[1])
            share = round((top_amt / total_exp) * 100)
            if share >= 40 and len(by_cat) > 1:
                recs.append(_recommendation(
                    "expenses", "opportunity", f"{top_cat} is your biggest cost",
                    f"{top_cat} makes up {share}% of your total expenses (₹{round(top_amt):,}). "
                    f"It's worth a closer look — even a small reduction here has an outsized effect on your profit.",
                    share,
                ))

    kpis = _dashboard_kpis(business_id)
    revenue = float(kpis.get("total_revenue") or 0)
    profit = float(kpis.get("total_profit") or 0)
    if revenue > 0:
        margin = round((profit / revenue) * 100)
        if margin < 15:
            recs.append(_recommendation(
                "margin", "warning", "Profit margin is thin",
                f"Your gross profit margin is about {margin}% of revenue. Consider reviewing supplier/cost prices, "
                f"or adjusting selling prices on your lower-margin products.",
                margin,
            ))
        elif margin >= 40:
            recs.append(_recommendation(
                "margin", "positive", "Healthy profit margin",
                f"Your gross profit margin is a strong {margin}% of revenue — whatever you're doing with pricing and costs is working.",
                margin,
            ))

    if kpis.get("total_orders", 0) == 0:
        recs = [_recommendation(
            "onboarding", "opportunity", "Let's get some data in",
            "Once you add or import a few orders, products and customers, this page will fill up with "
            "personalized insights about what's working and what needs attention.",
        )]

    order_priority = {"warning": 0, "opportunity": 1, "positive": 2}
    recs.sort(key=lambda r: order_priority.get(r["severity"], 3))
    return recs


@app.route("/api/recommendations", methods=["GET"])
def business_recommendations():
    business_id = resolve_business_id()
    return ok(_generate_recommendations(business_id))


# ----------------------------------------------------------------------------
# AI ASSISTANT — rich context + improved prompt
# ----------------------------------------------------------------------------
def _business_context(business_id):
    """
    Build a compact snapshot of the business for the LLM. Roughly 1.5k tokens.
    Everything here is already computed elsewhere in the app; we just aggregate.
    """
    kpis = _dashboard_kpis(business_id)

    # Business info
    biz_res = supabase.table("business") \
        .select("business_name, category, description") \
        .eq("business_id", business_id).limit(1).execute()
    biz = biz_res.data[0] if biz_res.data else {}

    # Top products (revenue + units)
    top_products = _top_products(business_id, limit=8)

    # Top customers (spend + order count) — reuse the same logic as analytics
    orders_res = supabase.table("orders") \
        .select("customer_id, total_amount, customers(customer_name)") \
        .eq("business_id", business_id).execute()
    cust_agg = {}
    for row in orders_res.data or []:
        cust = row.get("customers")
        name = cust["customer_name"] if cust else "Unknown"
        e = cust_agg.setdefault(name, {"name": name, "orders": 0, "spend": 0.0})
        e["orders"] += 1
        e["spend"] += float(row.get("total_amount") or 0)
    top_customers = sorted(
        cust_agg.values(), key=lambda r: r["spend"], reverse=True
    )[:8]
    for c in top_customers:
        c["spend"] = round(c["spend"], 2)

    # Low-stock items
    inv_res = supabase.table("inventory") \
        .select("item_name, quantity_available, reorder_level, status") \
        .eq("business_id", business_id).execute()
    low_stock = [
        {"item": r["item_name"], "qty": r["quantity_available"], "status": r["status"]}
        for r in (inv_res.data or [])
        if r.get("status") in ("Low Stock", "Out of Stock")
    ][:10]

    # Expense breakdown
    exp_res = supabase.table("expenses") \
        .select("category, amount").eq("business_id", business_id).execute()
    exp_agg = {}
    for r in exp_res.data or []:
        cat = r.get("category") or "Other"
        exp_agg[cat] = exp_agg.get(cat, 0) + float(r.get("amount") or 0)
    expense_breakdown = [
        {"category": k, "amount": round(v, 2)}
        for k, v in sorted(exp_agg.items(), key=lambda kv: kv[1], reverse=True)
    ]

    # Current recommendations
    try:
        recs = _generate_recommendations(business_id)
    except Exception:
        recs = []

    return {
        "business": {
            "name": biz.get("business_name"),
            "category": biz.get("category"),
            "description": biz.get("description"),
        },
        "kpis": kpis,
        "top_products": top_products,
        "top_customers": top_customers,
        "low_stock": low_stock,
        "expense_breakdown": expense_breakdown,
        "recommendations": [
            {"title": r["title"], "message": r["message"], "severity": r["severity"]}
            for r in recs[:5]
        ],
    }

@app.route("/api/assistant/chat", methods=["POST"])
@require_auth
def assistant_chat():
    if not GROQ_API_KEY:
        raise ApiError("GROQ_API_KEY is not configured on the server", 500)

    from openai import OpenAI
    client = OpenAI(
        api_key=GROQ_API_KEY,
        base_url="https://api.groq.com/openai/v1",
    )

    body = request.get_json(force=True) or {}
    message = str(body.get("message") or "").strip()
    history = body.get("history", [])
    if not message:
        raise ApiError("Missing 'message'", 400)
    if len(message) > 4_000 or not isinstance(history, list):
        raise ApiError("Invalid chat request", 400)

    business_id = g.business_id
    context = _business_context(business_id) if "_business_context" in globals() else None

    if context is None:
        kpis = _dashboard_kpis(business_id)
        biz_res = supabase.table("business").select("business_name, category") \
            .eq("business_id", business_id).limit(1).execute()
        biz = biz_res.data[0] if biz_res.data else {}
        context = {"business": biz, "kpis": kpis}

    biz_name = (context.get("business") or {}).get("name") or \
               (context.get("business") or {}).get("business_name") or "the business"

    system_prompt = f"""You are the Femify Assistant — a helpful, practical business advisor for a small home-run or shop business.

You are talking to the owner of "{biz_name}". They are NOT technical. They want short, direct, actionable answers in plain English, not dashboards-in-text form.

Here is the current snapshot of their business as JSON. Treat it as ground truth. Never invent numbers. If the answer isn't in this snapshot, say so and suggest where to look (e.g. "check the Orders tab").

=== BUSINESS SNAPSHOT ===
{json.dumps(context, default=str, indent=2)}
=== END SNAPSHOT ===

RULES:
1. Be concise — 2 to 4 sentences typically. Only go longer if the user asks for detail.
2. When relevant, mention specific product names, customer names, or rupee amounts from the snapshot.
3. Use the rupee symbol and Indian number formatting (e.g. Rs 12,500 or ₹12,500) — the business is in India.
4. Never say "based on the data provided" or "according to the snapshot" — just answer naturally.
5. If a question is ambiguous ("how am I doing?"), pick the most important thing to highlight and give one clear takeaway.
6. If asked what to do, use the "recommendations" list as your source — but paraphrase in your own words.
7. If the user asks about something the snapshot doesn't cover, be honest: say you can't predict, but you can point them at the trend.
8. Format your answer with light markdown so it reads clearly: use **bold** for the specific numbers, names, or amounts you want to highlight, and use "-" bullets when listing more than two items. Do not use headings or code blocks.

EXAMPLES:

User: "How is my business doing?"
Assistant: "You've earned Rs 9,650 in revenue so far with 15 orders. Profit is tight though — expenses (Rs 9,950) exceeded gross profit this month, so net is around -Rs 4,840. That's normal for a first month while you build the pantry; focus on getting more repeat orders from your 6 customers."

User: "Who are my best customers?"
Assistant: "Aarohi Mehta is your top spender at Rs 2,350 across 3 orders, followed by Priya Kulkarni (Rs 2,250, 3 orders) and Nisha Verma (Rs 2,020, 3 orders). Those three are worth looking after."

User: "What should I do this week?"
Assistant: "Two things. First, follow up with Rhea Shah and Sanika Joshi — they've each ordered twice, so they're on the edge of becoming regulars. Second, your Chocolate Truffle Cake is your top earner by revenue (Rs 2,250) — make sure you have ingredients on hand."

Now answer the user's question."""

    messages = [{"role": "system", "content": system_prompt}]
    for turn in history[-8:]:
        if isinstance(turn, dict) and turn.get("content"):
            role = "user" if turn.get("role") == "user" else "assistant"
            messages.append({"role": role, "content": str(turn["content"])[:2_000]})
    messages.append({"role": "user", "content": message})

    try:
        response = client.chat.completions.create(
            model=GROQ_MODEL,
            messages=messages,
            temperature=0.4,
            max_tokens=500,
        )
        reply = (response.choices[0].message.content or "").strip()
        if not reply:
            reply = "I couldn't generate a response. Please try again."
        return ok({"reply": reply})
    except Exception as e:
        print(f"[ASSISTANT] Groq error: {e}")
        raise ApiError(f"Assistant service unavailable: {e}", 500)
    
# ----------------------------------------------------------------------------
# VOICE ORDER — speak an order, AI turns it into a structured order
#   /api/orders/voice-parse  : works in demo mode AND for logged-in users
#   /api/orders/voice-create : logged-in users only (demo can't save)
# ----------------------------------------------------------------------------
VOICE_PAYMENT = {"Paid", "Pending", "Refunded", "Failed"}

# The landing-page demo is public and parses live while people talk, so it can
# fire several requests per order. Cap demo calls per visitor so nobody can run
# up your Groq bill. (In-memory: resets on restart, per server process.)
DEMO_VOICE_LIMIT = int(os.environ.get("DEMO_VOICE_LIMIT", 40))
DEMO_VOICE_WINDOW = timedelta(minutes=10)
_demo_voice_hits = {}


def _check_demo_voice_rate():
    ip = (request.headers.get("X-Forwarded-For") or request.remote_addr or "unknown").split(",")[0].strip()
    now = datetime.utcnow()
    hits = [t for t in _demo_voice_hits.get(ip, []) if now - t < DEMO_VOICE_WINDOW]
    if len(hits) >= DEMO_VOICE_LIMIT:
        _demo_voice_hits[ip] = hits
        raise ApiError("You've tried the demo a lot. Wait a few minutes, or sign up to keep going.", 429)
    hits.append(now)
    _demo_voice_hits[ip] = hits
    if len(_demo_voice_hits) > 5000:   # keep memory bounded
        for key in list(_demo_voice_hits)[:1000]:
            _demo_voice_hits.pop(key, None)


def _clean_voice_order(raw, business_id):
    raw = raw if isinstance(raw, dict) else {}

    items = []
    for it in raw.get("items") or []:
        if not isinstance(it, dict):
            continue
        name = str(it.get("product_name") or "").strip()
        if not name:
            continue
        try:
            qty = max(1, int(float(it.get("quantity") or 1)))
        except (ValueError, TypeError):
            qty = 1
        try:
            price = float(it["unit_price"]) if it.get("unit_price") not in (None, "") else None
        except (ValueError, TypeError):
            price = None
        items.append({"product_name": name, "quantity": qty, "unit_price": price})

    # Fill missing prices from the product catalog
    if any(i["unit_price"] is None for i in items):
        cat = supabase.table("products").select("product_name, selling_price") \
            .eq("business_id", business_id).execute().data or []
        lookup = {p["product_name"].strip().lower(): float(p.get("selling_price") or 0)
                  for p in cat if p.get("product_name")}
        for i in items:
            if i["unit_price"] is None:
                i["unit_price"] = lookup.get(i["product_name"].lower(), 0)

    delivery = raw.get("delivery_date")
    try:
        delivery = date.fromisoformat(str(delivery)).isoformat() if delivery else None
    except ValueError:
        delivery = None

    payment = str(raw.get("payment_status") or "Pending").strip().title()
    if payment not in VOICE_PAYMENT:
        payment = "Pending"

    return {
        "customer_name": str(raw.get("customer_name") or "").strip(),
        "phone": str(raw.get("phone") or "").strip() or None,
        "items": items,
        "delivery_date": delivery,
        "payment_status": payment,
        "special_instructions": str(raw.get("special_instructions") or "").strip() or None,
    }


@app.route("/api/orders/voice-parse", methods=["POST"])
def voice_parse_order():
    business_id = resolve_business_id()          # handles ?demo=true and real logins
    if not GROQ_API_KEY:
        raise ApiError("GROQ_API_KEY is not configured on the server", 500)

    body = request.get_json(force=True) or {}
    transcript = str(body.get("transcript") or "").strip()
    if not transcript:
        raise ApiError("Please say or type your order first", 400)
    if request.args.get("demo") == "true":
        _check_demo_voice_rate()
    limit = 500 if request.args.get("demo") == "true" else 2000
    if len(transcript) > limit:
        raise ApiError("That's too long — keep it to one order", 400)

    prods = supabase.table("products").select("product_name, selling_price") \
        .eq("business_id", business_id).limit(100).execute().data or []
    known = [f'{p["product_name"]} (Rs {p.get("selling_price")})' for p in prods if p.get("product_name")]

    system_prompt = f"""You turn a spoken order into JSON for a small Indian business.
Today's date is {date.today().isoformat()}. Resolve words like "tomorrow" or "Friday" into YYYY-MM-DD.
The speech may be English, Hindi or Gujarati (or mixed). Output product and customer names in English letters.

Known products: {", ".join(known) if known else "none yet"}.
If the person says a product that sounds like a known one, use the known name exactly.

Return ONLY this JSON:
{{"customer_name": string|null, "phone": string|null,
  "items": [{{"product_name": string, "quantity": number, "unit_price": number|null}}],
  "delivery_date": "YYYY-MM-DD"|null, "payment_status": "Paid"|"Pending",
  "special_instructions": string|null}}
Rules: never invent details. unit_price is null unless the person says a price. Default payment_status is "Pending"."""

    from openai import OpenAI
    client = OpenAI(api_key=GROQ_API_KEY, base_url="https://api.groq.com/openai/v1")
    try:
        resp = client.chat.completions.create(
            model=GROQ_MODEL,
            messages=[{"role": "system", "content": system_prompt},
                      {"role": "user", "content": transcript}],
            temperature=0.0,
            response_format={"type": "json_object"},
        )
        text = (resp.choices[0].message.content or "").strip()
        try:
            raw = json.loads(text)
        except json.JSONDecodeError:
            m = re.search(r"\{.*\}", text, re.S)
            raw = json.loads(m.group(0)) if m else {}
    except Exception as e:
        print(f"[VOICE ORDER] parse error: {e}")
        raise ApiError("Couldn't understand that order. Please try again.", 500)

    return ok({"transcript": transcript, "order": _clean_voice_order(raw, business_id)})


@app.route("/api/orders/voice-create", methods=["POST"])
@require_auth
def voice_create_order():
    body = request.get_json(force=True) or {}
    order = _clean_voice_order(body, g.business_id)
    if not order["customer_name"]:
        raise ApiError("Customer name is required", 400)
    if not order["items"]:
        raise ApiError("Add at least one item", 400)

    bid = g.business_id

    # Customer: find by phone, else by name, else create
    cq = supabase.table("customers").select("customer_id").eq("business_id", bid)
    cq = cq.eq("phone", order["phone"]) if order["phone"] else cq.eq("customer_name", order["customer_name"])
    found = cq.limit(1).execute()
    if found.data:
        customer_id = found.data[0]["customer_id"]
    else:
        customer_id = supabase.table("customers").insert({
            "business_id": bid,
            "customer_name": order["customer_name"],
            "phone": order["phone"],
            "customer_type": "New",
        }).execute().data[0]["customer_id"]

    # Products: match by name (ignoring capitals), else create
    catalog = supabase.table("products").select("product_id, product_name") \
        .eq("business_id", bid).limit(1000).execute().data or []
    by_name = {p["product_name"].strip().lower(): p["product_id"] for p in catalog if p.get("product_name")}

    lines, total = [], 0.0
    for it in order["items"]:
        pid = by_name.get(it["product_name"].lower())
        if not pid:
            pid = supabase.table("products").insert({
                "business_id": bid,
                "product_name": it["product_name"],
                "selling_price": it["unit_price"],
                "cost_price": 0,
                "status": "Active",
            }).execute().data[0]["product_id"]
            by_name[it["product_name"].lower()] = pid
        lines.append({"product_id": pid, "quantity": it["quantity"], "unit_price": it["unit_price"]})
        total += it["quantity"] * it["unit_price"]

    order_row = supabase.table("orders").insert({
        "business_id": bid,
        "customer_id": customer_id,
        "order_date": date.today().isoformat(),
        "delivery_date": order["delivery_date"],
        "payment_status": order["payment_status"],
        "order_status": "Processing",
        "special_instructions": order["special_instructions"],
        "total_amount": round(total, 2),
    }).execute().data[0]

    for ln in lines:
        supabase.table("order_items").insert({"order_id": order_row["order_id"], **ln}).execute()

    return ok({"order_id": order_row["order_id"], "total_amount": round(total, 2)}), 201



# ----------------------------------------------------------------------------
# ENTRYPOINT
# ----------------------------------------------------------------------------
if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5000))
    debug = os.environ.get("FLASK_DEBUG", "false").lower() == "true"
    app.run(host="0.0.0.0", port=port, debug=debug, threaded=True)