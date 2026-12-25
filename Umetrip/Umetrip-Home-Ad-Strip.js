// Remove Umetrip homepage ad cards from the umehome native gateway response.
// The response is a protobuf-style envelope containing repeated cards; ad cards
// are JSON payloads with "trackName":"advert" nested at f7.f1.f2.f5[].f8.f7.
// Run with Surge script parameters: requires-body=true,binary-body-mode=true

(function () {
  const input = $response && $response.body;
  if (!input || typeof input.length !== 'number') {
    $done({});
    return;
  }

  function readVarint(buf, pos) {
    let value = 0;
    let shift = 0;
    let start = pos;
    while (pos < buf.length && shift <= 63) {
      const byte = buf[pos++];
      value += (byte & 0x7f) * Math.pow(2, shift);
      if ((byte & 0x80) === 0) {
        return { value: value, next: pos, raw: buf.subarray(start, pos) };
      }
      shift += 7;
    }
    throw new Error('invalid varint');
  }

  function encodeVarint(value) {
    const bytes = [];
    let v = value;
    while (v >= 0x80) {
      bytes.push((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    bytes.push(v);
    return Uint8Array.from(bytes);
  }

  function parseFields(buf) {
    const fields = [];
    let pos = 0;
    while (pos < buf.length) {
      const tag = readVarint(buf, pos);
      pos = tag.next;
      const field = Math.floor(tag.value / 8);
      const wire = tag.value & 7;
      if (field === 0) throw new Error('invalid field');
      if (wire === 0) {
        const v = readVarint(buf, pos);
        pos = v.next;
        fields.push({ field: field, wire: wire, value: v.value });
      } else if (wire === 1) {
        if (pos + 8 > buf.length) throw new Error('truncated');
        fields.push({ field: field, wire: wire, value: buf.subarray(pos, pos + 8) });
        pos += 8;
      } else if (wire === 2) {
        const len = readVarint(buf, pos);
        pos = len.next;
        const end = pos + len.value;
        if (end > buf.length) throw new Error('truncated');
        fields.push({ field: field, wire: wire, value: buf.subarray(pos, end) });
        pos = end;
      } else if (wire === 5) {
        if (pos + 4 > buf.length) throw new Error('truncated');
        fields.push({ field: field, wire: wire, value: buf.subarray(pos, pos + 4) });
        pos += 4;
      } else {
        throw new Error('unsupported wire type');
      }
    }
    return fields;
  }

  function encodeFields(fields) {
    const parts = [];
    let total = 0;
    function push(part) {
      parts.push(part);
      total += part.length;
    }
    for (const f of fields) {
      push(encodeVarint(f.field * 8 + f.wire));
      if (f.wire === 0) {
        push(encodeVarint(f.value));
      } else if (f.wire === 2) {
        push(encodeVarint(f.value.length));
        push(f.value);
      } else {
        push(f.value);
      }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.length;
    }
    return out;
  }

  function containsAdMarker(buf) {
    let s = '';
    const chunk = 4096;
    for (let i = 0; i < buf.length; i += chunk) {
      s += String.fromCharCode.apply(null, buf.subarray(i, Math.min(i + chunk, buf.length)));
    }
    return s.indexOf('"trackName":"advert"') !== -1 ||
           s.indexOf('"serviceTrack":"advert_') !== -1;
  }

  function getOne(fields, field) {
    for (const f of fields) {
      if (f.field === field && f.wire === 2) return f;
    }
    return null;
  }

  let removed = 0;
  try {
    const outer = parseFields(input);
    const f7 = getOne(outer, 7);
    if (!f7) throw new Error('no f7');
    const f7Fields = parseFields(f7.value);
    const f1 = getOne(f7Fields, 1);
    if (!f1) throw new Error('no f7.f1');
    const f1Fields = parseFields(f1.value);
    const f2 = getOne(f1Fields, 2);
    if (!f2) throw new Error('no f7.f1.f2');
    const f2Fields = parseFields(f2.value);

    const kept = [];
    for (const f of f2Fields) {
      if (f.field === 5 && f.wire === 2 && containsAdMarker(f.value)) {
        removed++;
        continue;
      }
      kept.push(f);
    }

    if (removed === 0) {
      $done({});
      return;
    }

    f2.value = encodeFields(kept);
    f1.value = encodeFields(f1Fields);
    f7.value = encodeFields(f7Fields);
    const result = encodeFields(outer);
    $done({ body: result });
  } catch (e) {
    // Fail open: leave the response untouched if the layout changes.
    $done({});
  }
})();
