"""Private Docker archive proof. Never extracts or prints config/layer contents."""
from __future__ import annotations
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys
import tarfile
import uuid

LIMIT = 4 * 1024**3
MAX_MEMBERS = 4096
MARKER = ".reader-rollback-proof"
PREFIX = "reader-rollback-proof-"

class Refused(Exception):
    def __init__(self, code): self.code = code

def require(ok, code):
    if not ok: raise Refused(code)

def sha(value): return hashlib.sha256(value).hexdigest()

def object_pairs(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate_json_key")
        result[key] = value
    return result

def json_value(data):
    try: return json.loads(data.decode("utf-8", "strict"), object_pairs_hook=object_pairs)
    except Refused: raise
    except Exception: raise Refused("invalid_json")

def safe_name(name):
    require(isinstance(name, str) and 0 < len(name) <= 1024 and not any(ord(c) < 32 for c in name), "unsafe_member")
    require("\\" not in name and ":" not in name and not name.startswith("/"), "unsafe_member")
    clean = name.rstrip("/")
    require(clean and all(part not in ("", ".", "..") for part in clean.split("/")), "unsafe_member")
    require(not PurePosixPath(clean).is_absolute(), "unsafe_member")
    return clean

def stamp(value):
    # This bundled Windows Python reports lstat.ctime as birth time but fstat.ctime
    # as change time after a write. Both expose the same explicit birthtime field.
    # Use that plus mtime on Windows; POSIX retains its real change-time check.
    if os.name == "nt":
        require(hasattr(value, "st_birthtime_ns"), "birthtime_unavailable")
        change = value.st_birthtime_ns
    else: change = value.st_ctime_ns
    return (value.st_dev, value.st_ino, value.st_mode, value.st_nlink, value.st_size, value.st_mtime_ns, change)

def regular(path, maximum=LIMIT):
    value = path.lstat()
    require(stat.S_ISREG(value.st_mode) and not path.is_symlink() and value.st_nlink == 1 and 0 < value.st_size <= maximum, "unsafe_input")
    require(path.resolve() == path, "unsafe_input")
    return value

def checked_root(value):
    root = Path(value)
    require(root.is_absolute(), "unsafe_root")
    require(root.name.startswith(PREFIX) and re.fullmatch(r"[a-f0-9]{24}", root.name[len(PREFIX):]), "unsafe_root")
    var = Path(__file__).resolve().parent.parent / "var"
    require(root.parent.resolve() == var.resolve() and root.resolve() == root, "unsafe_root")
    for item in [root, *root.parents]:
        require(not item.is_symlink() and item.is_dir(), "unsafe_root")
    marker = root / MARKER
    regular(marker, 128)
    nonce = root.name[len(PREFIX):]
    require(marker.read_bytes() == (nonce + "\n").encode(), "unsafe_root")
    if os.name != "nt":
        require(root.stat().st_uid == os.getuid() and root.stat().st_mode & 0o077 == 0, "unsafe_root")
    return root, nonce

def read_exact(source, size):
    parts = []
    while size:
        value = source.read(min(size, 1024 * 1024))
        require(value, "truncated_archive")
        parts.append(value); size -= len(value)
    return b"".join(parts)

def hash_stream(source, size):
    digest = hashlib.sha256()
    while size:
        value = source.read(min(size, 1024 * 1024))
        require(value, "truncated_archive")
        size -= len(value); digest.update(value)
    return digest.hexdigest()

def scan(path, expected):
    require(re.fullmatch(r"[a-f0-9]{64}", expected) is not None, "invalid_expected_config")
    before = regular(path)
    records, members, manifest_bytes, repositories = {}, {}, None, None
    try:
        with path.open("rb") as handle:
            opened = os.fstat(handle.fileno())
            require(stamp(opened) == stamp(before), "input_changed_scan_open")
            before = opened
            with tarfile.open(fileobj=handle, mode="r:") as archive:
                for member in archive:
                    name = safe_name(member.name)
                    require(name not in records and len(records) < MAX_MEMBERS, "duplicate_or_excess_members")
                    require(member.isfile() or member.isdir(), "linked_or_special_member")
                    require(0 <= member.size <= LIMIT and member.offset_data + member.size <= before.st_size, "invalid_member_size")
                    if member.isdir():
                        require(member.size == 0, "invalid_member_size")
                        digest = sha(b"")
                    else:
                        payload = archive.extractfile(member)
                        require(payload is not None, "invalid_member")
                        if name in ("manifest.json", "repositories"):
                            require(member.size <= 1024 * 1024, "metadata_limit")
                            raw = read_exact(payload, member.size); digest = sha(raw)
                            if name == "manifest.json": manifest_bytes = raw
                            else: repositories = json_value(raw)
                        else: digest = hash_stream(payload, member.size)
                    records[name] = {"name": name, "kind": "file" if member.isfile() else "directory", "bytes": member.size, "sha256": digest}
                    members[name] = member
                end = archive.offset
            handle.seek(end)
            trailer = 0
            while True:
                data = handle.read(1024 * 1024)
                if not data: break
                trailer += len(data); require(not any(data), "trailing_archive_content")
            require(trailer >= 1024 and before.st_size % 512 == 0, "truncated_archive")
            handle.seek(0)
            archive_hash = hash_stream(handle, before.st_size)
            require(stamp(os.fstat(handle.fileno())) == stamp(before), "input_changed_scan_handle")
    except Refused: raise
    except Exception: raise Refused("invalid_archive")
    path_after = path.lstat()
    require(stamp(path_after) == stamp(before), "input_changed_scan_path")
    require(manifest_bytes is not None, "manifest_missing")
    manifest = json_value(manifest_bytes)
    require(isinstance(manifest, list) and len(manifest) == 1 and isinstance(manifest[0], dict), "one_image_required")
    item = manifest[0]
    require(set(item) <= {"Config", "RepoTags", "Layers", "LayerSources"} and {"Config", "RepoTags", "Layers"} <= set(item), "manifest_fields")
    config = safe_name(item["Config"])
    require(config in records and records[config]["kind"] == "file" and records[config]["sha256"] == expected, "config_digest_mismatch")
    tags, layers = item["RepoTags"], item["Layers"]
    require(tags is None or isinstance(tags, list) and len(tags) <= 100 and all(isinstance(tag, str) and 0 < len(tag) < 256 and not any(ord(c) < 32 for c in tag) for tag in tags), "manifest_tags")
    require(isinstance(layers, list) and 0 < len(layers) <= 1024 and len(set(layers)) == len(layers), "manifest_layers")
    for name in layers:
        safe_name(name)
        require(name in records and records[name]["kind"] == "file", "layer_missing")
    oci = "index.json" in records or "oci-layout" in records
    safe = {"format": "reader-rollback-archive-proof/1", "archiveBytes": before.st_size, "archiveSha256": archive_hash, "memberCount": len(records), "imageCount": 1,
            "configSha256": expected, "layerHashes": [{"sha256": records[name]["sha256"], "bytes": records[name]["bytes"]} for name in layers],
            "memberPayloadSha256": sha(json.dumps(list(records.values()), separators=(",", ":"), ensure_ascii=True).encode()),
            "containsOciLayout": oci, "nonemptyLegacyRepositories": repositories not in (None, {}), "extractedFiles": False, "privateContentPrinted": False}
    return safe, records, manifest, members, before

def copy_range(source, destination, size):
    while size:
        data = source.read(min(size, 1024 * 1024)); require(data, "input_changed")
        destination.write(data); size -= len(data)

def single_oci_index(path, records, members, manifest, expected):
    # Only the observed, untagged single-image OCI shape is accepted. Configs and
    # layers stay opaque; only the referenced image-manifest descriptors are read.
    def metadata(name):
        require(name in records and records[name]["kind"] == "file" and records[name]["bytes"] <= 1024 * 1024, "invalid_oci_metadata")
        with path.open("rb") as handle:
            handle.seek(members[name].offset_data)
            return json_value(read_exact(handle, members[name].size))
    require(metadata("oci-layout") == {"imageLayoutVersion": "1.0.0"}, "unsupported_oci_layout")
    index = metadata("index.json")
    require(isinstance(index, dict) and set(index) == {"schemaVersion", "mediaType", "manifests"} and index["schemaVersion"] == 2
            and index["mediaType"] == "application/vnd.oci.image.index.v1+json" and isinstance(index["manifests"], list) and len(index["manifests"]) == 1, "one_oci_image_required")
    descriptor = index["manifests"][0]
    require(isinstance(descriptor, dict) and set(descriptor) == {"mediaType", "digest", "size"}
            and descriptor["mediaType"] == "application/vnd.oci.image.manifest.v1+json", "untagged_oci_descriptor_required")
    def blob(desc, media):
        require(isinstance(desc, dict) and set(desc) == {"mediaType", "digest", "size"} and desc["mediaType"] in media
                and isinstance(desc["digest"], str) and re.fullmatch(r"sha256:[a-f0-9]{64}", desc["digest"])
                and type(desc["size"]) is int and desc["size"] > 0, "invalid_oci_descriptor")
        name = "blobs/sha256/" + desc["digest"][7:]
        require(name in records and records[name]["kind"] == "file" and records[name]["sha256"] == desc["digest"][7:]
                and records[name]["bytes"] == desc["size"], "oci_blob_mismatch")
        return name
    image_name = blob(descriptor, {"application/vnd.oci.image.manifest.v1+json"})
    image = metadata(image_name)
    require(isinstance(image, dict) and set(image) == {"schemaVersion", "mediaType", "config", "layers"} and image["schemaVersion"] == 2
            and image["mediaType"] == descriptor["mediaType"] and isinstance(image["layers"], list), "invalid_oci_image_manifest")
    config = blob(image["config"], {"application/vnd.oci.image.config.v1+json"})
    layers = [blob(value, {"application/vnd.oci.image.layer.v1.tar"}) for value in image["layers"]]
    require(config == manifest[0]["Config"] and records[config]["sha256"] == expected and layers == manifest[0]["Layers"]
            and manifest[0]["RepoTags"] in (None, []), "oci_compatibility_mismatch")
    referenced = {config, image_name, *layers}
    sources = manifest[0].get("LayerSources", {})
    require(isinstance(sources, dict), "invalid_layer_sources")
    if sources:
        require(set(sources) == {"sha256:" + records[name]["sha256"] for name in layers}, "invalid_layer_source_keys")
        referenced.update(blob(value, {"application/vnd.oci.image.layer.v1.tar"}) for value in sources.values())
    # Docker save also carries legacy layer-config blobs outside the OCI graph.
    # They are inert when the sole root index points only to the checked image.
    # Keep them opaque and byte-identical; permit no alternative root metadata.
    require(all(record["kind"] == "directory" or name in referenced or name in {"manifest.json", "index.json", "oci-layout", "repositories"}
                or re.fullmatch(r"blobs/sha256/[a-f0-9]{64}", name) and name[13:] == record["sha256"]
                for name, record in records.items()), "unreferenced_oci_blob")
    return index

def rewrite(root_value, expected):
    root, nonce = checked_root(root_value)
    source_path, final = root / "original.tar", root / "retagged.tar"
    require(not final.exists() and not final.is_symlink(), "output_exists")
    before_proof, records, manifest, members, before = scan(source_path, expected)
    require(not before_proof["nonemptyLegacyRepositories"], "unsupported_tag_layout")
    changed = json.loads(json.dumps(manifest)); changed[0]["RepoTags"] = ["reader-rollback-proof:" + nonce]
    changes = {"manifest.json": changed}
    if before_proof["containsOciLayout"]:
        index = single_oci_index(source_path, records, members, manifest, expected)
        # Match containerd's archive reference convention: canonical image name
        # plus tag-only OCI ref name. Both point to the unchanged image manifest.
        index["manifests"][0]["annotations"] = {"io.containerd.image.name": "docker.io/library/reader-rollback-proof:" + nonce,
                                                "org.opencontainers.image.ref.name": nonce}
        changes["index.json"] = index
    payloads = {name: json.dumps(value, separators=(",", ":"), ensure_ascii=True).encode() for name, value in changes.items()}
    for name, payload in payloads.items():
        require(members[name].isfile() and "size" not in members[name].pax_headers and len(payload) <= 1024 * 1024, "unsupported_manifest_header")
    staging = root / (".retag-" + uuid.uuid4().hex + ".tar")
    created = False
    try:
        with source_path.open("rb") as source, staging.open("xb") as destination:
            created = True
            if os.name != "nt": os.chmod(staging, 0o600)
            require(stamp(os.fstat(source.fileno())) == stamp(before), "input_changed_rewrite_open")
            for name in sorted(payloads, key=lambda item: members[item].offset_data):
                member, payload = members[name], payloads[name]
                header_start = member.offset_data - 512
                require(header_start >= source.tell(), "overlapping_metadata")
                copy_range(source, destination, header_start - source.tell())
                header = bytearray(read_exact(source, 512))
                require(header[156] in (0, 48), "unsupported_manifest_header")
                header[124:136] = (format(len(payload), "011o") + "\0").encode()
                header[148:156] = b" " * 8
                header[148:156] = (format(sum(header), "06o") + "\0 ").encode()
                destination.write(header); destination.write(payload); destination.write(b"\0" * ((-len(payload)) % 512))
                source.seek(member.offset_data + ((member.size + 511) // 512) * 512)
            copy_range(source, destination, before.st_size - source.tell())
            destination.flush(); os.fsync(destination.fileno())
            require(stamp(os.fstat(source.fileno())) == stamp(before), "input_changed_rewrite_handle")
        after_proof, after_records, after_manifest, _, _ = scan(staging, expected)
        require(after_manifest == changed and records.keys() == after_records.keys(), "retag_verification_failed")
        require(all(record == after_records[name] for name, record in records.items() if name not in changes), "member_payload_changed")
        # scan checked every member; the bytes written above are the complete,
        # bounded JSON payloads. Their hashes must match before publication.
        require(all(after_records[name]["sha256"] == sha(payload) for name, payload in payloads.items()), "tag_metadata_mismatch")
        require(stamp(source_path.lstat()) == stamp(before), "input_changed_rewrite_path")
        checked_root(root_value)
        # Atomic no-overwrite publication; the source archive is never removed.
        os.link(staging, final); staging.unlink(); created = False
        return {**after_proof, "mode": "retag", "repoTag": "reader-rollback-proof:" + nonce, "originalConfigPreserved": True,
                "originalLayersPreserved": before_proof["layerHashes"] == after_proof["layerHashes"], "otherMemberPayloadsPreserved": True,
                "modifiedTagMetadata": sorted(changes), "referencedBlobPayloadsPreserved": True,
                "sourceArchivePreserved": True, "originalArchiveSha256": before_proof["archiveSha256"], "completed": True}
    finally:
        if created and staging.exists():
            checked_root(root_value)
            require(staging.is_file() and not staging.is_symlink() and staging.stat().st_nlink == 1, "cleanup_refused")
            staging.unlink()

def inspect_stream(root_value, expected):
    root, _ = checked_root(root_value)
    staging = root / (".roundtrip-" + uuid.uuid4().hex + ".tar")
    try:
        with staging.open("xb") as output:
            if os.name != "nt": os.chmod(staging, 0o600)
            size = 0
            while True:
                data = sys.stdin.buffer.read(1024 * 1024)
                if not data: break
                size += len(data); require(size <= LIMIT, "archive_limit")
                output.write(data)
            output.flush(); os.fsync(output.fileno())
        result, *_ = scan(staging, expected)
        return {**result, "mode": "inspect-stream", "completed": True}
    finally:
        if staging.exists():
            checked_root(root_value)
            require(staging.is_file() and not staging.is_symlink() and staging.stat().st_nlink == 1, "cleanup_refused")
            staging.unlink()

def main(args):
    if not args or args == ["--plan"]:
        return {"format": "reader-rollback-archive-proof/1", "mode": "plan", "privateInputsRead": False, "resourcesStarted": False, "extractedFiles": False}
    mode, root, expected = None, None, None
    seen = set()
    for arg in args:
        name = arg.split("=", 1)[0]
        require(name not in seen, "duplicate_option"); seen.add(name)
        if arg in ("--retag", "--inspect-stream", "--inspect-original"):
            require(mode is None, "one_mode_required"); mode = arg[2:]
        elif arg.startswith("--root="): root = arg[7:]
        elif arg.startswith("--expected-config="): expected = arg[18:]
        else: raise Refused("unsupported_option")
    require(mode is not None and root is not None and expected is not None, "explicit_inputs_required")
    require(re.fullmatch(r"[a-f0-9]{64}", expected) is not None, "invalid_expected_config")
    if mode == "retag": return rewrite(root, expected)
    if mode == "inspect-original":
        checked, _ = checked_root(root)
        result, *_ = scan(checked / "original.tar", expected)
        return {**result, "mode": mode, "completed": True}
    return inspect_stream(root, expected)

if __name__ == "__main__":
    try: print(json.dumps(main(sys.argv[1:]), separators=(",", ":")))
    except Refused as error:
        print(json.dumps({"format": "reader-rollback-archive-proof/1", "completed": False, "code": error.code}), file=sys.stderr); sys.exit(1)
    except Exception:
        print(json.dumps({"format": "reader-rollback-archive-proof/1", "completed": False, "code": "archive_io_failed"}), file=sys.stderr); sys.exit(1)
