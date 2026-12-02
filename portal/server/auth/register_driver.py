"""Passkey registration parity: builds ceremonies and runs them through the real webauthn.py.

python -I register_driver.py gen <out.json>    every case's inputs (client data, attestation object...)
python -I register_driver.py run <cases.json>  one JSON line per case: what verify_registration says

Ceremonies are built with the tests' own CBOR encoder (tests/conftest.py), one thing wrong per refusal.
register.test.ts runs the same bytes through register.ts and compares the lines as text.
"""

import hashlib
import json
import sys
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric import ec

PORTAL = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(PORTAL / "tests"), str(PORTAL / "dashboard")]
from conftest import cbor  # noqa: E402
from portal import webauthn  # noqa: E402

RP_ID = "portal.example.test"
ORIGIN = "https://portal.example.test"
ANDROID = webauthn.android_origin(":".join(f"{i:02X}" for i in range(32)))
CHALLENGE = bytes(range(32))
CRED = b"cred-made-up-0001"


def client(kind="webauthn.create", challenge=CHALLENGE, origin=ORIGIN, **extra):
    body = {"type": kind, "challenge": webauthn.b64url(challenge), "origin": origin, **extra}
    return json.dumps(body).encode()


def ec_cose(change=None, scalar=7):
    numbers = ec.derive_private_key(scalar, ec.SECP256R1()).public_key().public_numbers()
    key = {1: 2, 3: -7, -1: 1, -2: numbers.x.to_bytes(32, "big"), -3: numbers.y.to_bytes(32, "big")}
    key.update(change or {})
    return cbor({k: v for k, v in key.items() if v is not None})


def rsa_cose(e=None, n=None):
    # Fixed public modulus from a generated 2048-bit RSA test key, so ceremonies can be re-recorded.
    modulus = bytes.fromhex(
        "bccd9a6ca41e68ecf69e50febae1b2619b97aa0c0363213769d9b7f17541d45f"
        "354292cf511c07e11563167b92606d1f230768320a2ffffc289e4b561c5ef4ec"
        "3345d5a18400b9a507b046c4fff654320d437071006fa3bd2ef1cc8a17b2e637"
        "db23d6f4d02d0ff4ac36918c1801afac8ec7d9b888cd73b7b73aa725af7e43a1"
        "c869704181481b538bd593b75cb0ec3220145faa376c0e4bbcccd48d91ed621b"
        "fa13c9257e00a17a3febb710745d560b6a66589b32eac950bf8c5a73216e92ab"
        "03d292872c165cd2688d6e7cb6bf01280cebefa44396bbd1196befd557226c70"
        "f958ce1215bb2acb273286511d709301cbb7b6b1d0933844900831ff622793a5"
    )
    n_bytes = n if n is not None else modulus
    e_bytes = e if e is not None else b"\x01\x00\x01"
    return cbor({1: 3, 3: -257, -1: n_bytes, -2: e_bytes})


def auth_data(flags=0x45, count=0, rp_id=RP_ID, cred=CRED, key=None, length=None, tail=b""):
    attested = b""
    if flags & 0x40:
        key = ec_cose() if key is None else key
        attested = b"\x00" * 16 + (len(cred) if length is None else length).to_bytes(2, "big") + cred + key
    return hashlib.sha256(rp_id.encode()).digest() + bytes([flags]) + count.to_bytes(4, "big") + attested + tail


def attestation(data=None, **extra):
    return cbor({"fmt": "none", "attStmt": {}, "authData": auth_data() if data is None else data, **extra})


def case(name, *, client_data=None, att=None, challenge=CHALLENGE, origins=(ORIGIN,), rp_id=RP_ID):
    return {
        "name": name,
        "client": (client() if client_data is None else client_data).hex(),
        "att": (attestation() if att is None else att).hex(),
        "challenge": challenge.hex(),
        "origins": list(origins),
        "rp_id": rp_id,
    }


def nested(depth):
    """An array holding an array ... `depth` levels down, then 0."""
    return bytes([0x81]) * depth + b"\x00"


def cases():
    good = attestation()
    return [
        case("an ES256 passkey registers"),
        case("an RS256 passkey registers", att=attestation(auth_data(key=rsa_cose()))),
        case("the Android app's origin is accepted when allowed", client_data=client(origin=ANDROID), origins=(ORIGIN, ANDROID)),
        case("a counter already moved on is kept", att=attestation(auth_data(count=0xFFFFFFFF))),
        case("extension bytes after the key are not part of the stored key", att=attestation(auth_data(tail=cbor({"credProtect": 2})))),
        case("an empty credential id", att=attestation(auth_data(cred=b""))),
        case("a long credential id", att=attestation(auth_data(cred=b"x" * 1023))),
        case("extra attestation fields are ignored", att=attestation(fmt2="packed", x=[1, 2])),
        case("crossOrigin false is fine", client_data=client(crossOrigin=False)),
        case("crossOrigin 0 and empty are fine", client_data=client(crossOrigin="")),
        case("client data with a BOM", client_data=b"\xef\xbb\xbf" + client()),
        case("client data in UTF-16", client_data=client().decode().encode("utf-16")),
        case("client data with unicode and escapes", client_data=json.dumps({"type": "webauthn.create", "challenge": webauthn.b64url(CHALLENGE), "origin": ORIGIN, "x": "\u00e9\U0001f600"}, ensure_ascii=False).encode()),
        # Refusals: exactly one thing wrong each.
        case("wrong origin", client_data=client(origin="https://evil.example.test")),
        case("origin missing", client_data=json.dumps({"type": "webauthn.create", "challenge": webauthn.b64url(CHALLENGE)}).encode()),
        case("origin with a trailing slash", client_data=client(origin=ORIGIN + "/")),
        case("origin in another case", client_data=client(origin=ORIGIN.upper())),
        case("the Android origin when the app isn't allowed", client_data=client(origin=ANDROID)),
        case("origin is a list", client_data=client(origin=[ORIGIN])),
        case("cross-origin ceremony", client_data=client(crossOrigin=True)),
        case("cross-origin as a string", client_data=client(crossOrigin="yes")),
        case("cross-origin as 1", client_data=client(crossOrigin=1)),
        case("a sign-in ceremony sent to registration", client_data=client(kind="webauthn.get")),
        case("ceremony type missing", client_data=json.dumps({"challenge": webauthn.b64url(CHALLENGE), "origin": ORIGIN}).encode()),
        case("bad challenge", client_data=client(challenge=bytes(32))),
        case("challenge one byte short", client_data=client(challenge=CHALLENGE[:31])),
        case("challenge missing", client_data=json.dumps({"type": "webauthn.create", "origin": ORIGIN}).encode()),
        case("challenge is not base64url", client_data=client(challenge=b"").replace(b'"challenge": ""', b'"challenge": "A"')),
        case("the right challenge with more after an = inside it", client_data=client().replace(webauthn.b64url(CHALLENGE).encode(), webauthn.b64url(CHALLENGE).encode() + b"=AAAA")),
        case("the right challenge with padding after it", client_data=client().replace(webauthn.b64url(CHALLENGE).encode(), webauthn.b64url(CHALLENGE).encode() + b"=")),
        case("the right challenge with non-ASCII in it", client_data=client().replace(webauthn.b64url(CHALLENGE).encode(), webauthn.b64url(CHALLENGE).encode() + "\u00e9".encode())),
        case("challenge is a number", client_data=client().replace(b'"challenge": "' + webauthn.b64url(CHALLENGE).encode() + b'"', b'"challenge": 5')),
        case("client data is not JSON", client_data=b"{bad"),
        case("client data is not UTF-8", client_data=b'{"type": "\xff"}'),
        case("client data is empty", client_data=b""),
        case("client data is a list", client_data=b"[1]"),
        case("attestation is not CBOR", att=b"\xff"),
        case("attestation is empty", att=b""),
        case("attestation is truncated", att=good[:-1]),
        case("attestation has trailing bytes", att=good + b"\x00"),
        case("attestation is oversized: a length past the end", att=bytes([0xA1, 0x68]) + b"authData" + bytes([0x5A, 0xFF, 0xFF, 0xFF, 0xFF])),
        case("attestation nested 32 deep is read", att=bytes([0xA2]) + cbor("x") + nested(31) + cbor("authData") + cbor(auth_data())),
        case("attestation nested 33 deep is refused", att=bytes([0xA2]) + cbor("x") + nested(32) + cbor("authData") + cbor(auth_data())),
        case("attestation with an indefinite-length map", att=bytes([0xBF]) + cbor("authData") + cbor(auth_data()) + b"\xff"),
        case("attestation with a tag", att=bytes([0xC0]) + good),
        case("attestation with a list as a map key", att=bytes([0xA1, 0x80, 0x01])),
        case("attestation with bad UTF-8 in a key", att=bytes([0xA1, 0x62, 0xFF, 0xFE, 0x01])),
        case("attestation is a list", att=cbor([auth_data()])),
        case("attestation has no authData", att=cbor({"fmt": "none", "attStmt": {}})),
        case("authData is text", att=cbor({"fmt": "none", "authData": "not bytes"})),
        case("authData key repeated: the last one counts", att=bytes([0xA2]) + cbor("authData") + cbor(b"short") + cbor("authData") + cbor(auth_data())),
        case("authenticator data too short", att=attestation(auth_data(flags=0x05)[:36])),
        case("authenticator data of exactly 37 bytes without a credential", att=attestation(auth_data(flags=0x05))),
        case("wrong RP ID hash", att=attestation(auth_data(rp_id="evil.example.test"))),
        case("RP ID of the right site but another case", rp_id=RP_ID.upper()),
        case("user not present", att=attestation(auth_data(flags=0x44))),
        case("user not verified", att=attestation(auth_data(flags=0x41))),
        case("neither flag", att=attestation(auth_data(flags=0x40))),
        case("every flag bit set", att=attestation(auth_data(flags=0xFF))),
        case("no attested credential", att=attestation(auth_data(flags=0x05))),
        case("attested credential data too short", att=attestation(auth_data()[:54])),
        case("attested credential data of exactly 55 bytes", att=attestation(auth_data()[:53] + b"\x00\x00")),
        case("credential id truncated", att=attestation(auth_data(length=len(CRED) + 100, key=b""))),
        case("credential id length runs one past the end", att=attestation(auth_data(cred=b"abc", key=b"", length=4))),
        case("credential public key is not CBOR", att=attestation(auth_data(key=b"\xff"))),
        case("credential public key is truncated", att=attestation(auth_data(key=ec_cose()[:-1]))),
        case("credential public key is missing", att=attestation(auth_data(key=b""))),
        case("credential public key is not a map", att=attestation(auth_data(key=cbor([1, 2])))),
        case("unsupported algorithm (EdDSA)", att=attestation(auth_data(key=cbor({1: 1, 3: -8, -1: 6, -2: b"\x00" * 32})))),
        case("ES256 on the wrong curve", att=attestation(auth_data(key=ec_cose({-1: 2})))),
        case("ES256 with an RSA key type", att=attestation(auth_data(key=ec_cose({1: 3})))),
        case("ES256 x one byte short", att=attestation(auth_data(key=ec_cose({-2: b"\x01" * 31})))),
        case("ES256 y one byte short", att=attestation(auth_data(key=ec_cose({-3: b"\x01" * 31})))),
        case("ES256 y missing", att=attestation(auth_data(key=ec_cose({-3: None})))),
        case("ES256 x as text", att=attestation(auth_data(key=ec_cose({-2: "x" * 32})))),
        case("ES256 point off the curve", att=attestation(auth_data(key=ec_cose({-3: b"\x00" * 32})))),
        case("ES256 point at x = p", att=attestation(auth_data(key=ec_cose({-2: (2**256 - 2**224 + 2**192 + 2**96 - 1).to_bytes(32, "big")})))),
        case("ES256 algorithm as true-valued kty", att=attestation(auth_data(key=ec_cose({-1: True})))),
        case("RS256 with an even exponent", att=attestation(auth_data(key=rsa_cose(e=b"\x01\x00\x00")))),
        case("RS256 with exponent 2", att=attestation(auth_data(key=rsa_cose(e=b"\x02")))),
        case("RS256 with a modulus of 2", att=attestation(auth_data(key=rsa_cose(e=b"\x03", n=b"\x02")))),
        case("RS256 with exponent 1", att=attestation(auth_data(key=rsa_cose(e=b"\x01")))),
        case("RS256 with an empty modulus", att=attestation(auth_data(key=rsa_cose(n=b"")))),
        case("RS256 with exponent not below the modulus", att=attestation(auth_data(key=rsa_cose(e=b"\x0f", n=b"\x0f")))),
        case("RS256 with a text modulus", att=attestation(auth_data(key=rsa_cose(n="n")))),
        case("algorithm missing", att=attestation(auth_data(key=ec_cose({3: None})))),
        case("a tiny RSA key is accepted the way Python accepts it", att=attestation(auth_data(key=rsa_cose(e=b"\x03", n=b"\x0f")))),
    ]


def outcome(error):
    if isinstance(error, ValueError):
        return {"error": ["ValueError", str(error)]}
    return {"error": ["crash"]}


def run(item):
    try:
        got = webauthn.verify_registration(
            client_data_json=bytes.fromhex(item["client"]),
            attestation_object=bytes.fromhex(item["att"]),
            challenge=bytes.fromhex(item["challenge"]),
            origin=set(item["origins"]),
            rp_id=item["rp_id"],
        )
        return {"ok": [got.credential_id.hex(), got.cose_key.hex(), got.sign_count]}
    except Exception as error:  # noqa: BLE001 - the class and message are what's compared
        return outcome(error)


def main():
    if sys.argv[1] == "gen":
        Path(sys.argv[2]).write_text(json.dumps(cases()))
        return
    for item in json.loads(Path(sys.argv[2]).read_text()):
        sys.stdout.write(json.dumps(run(item)) + "\n")


if __name__ == "__main__":
    main()
