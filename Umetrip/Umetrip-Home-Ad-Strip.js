// Remove Umetrip ad / operation promotion cards from the native gateway responses.
// - umehome: drops advert cards and operation/air promotion SECTION cards
//   (keeps functional sections such as 航班服务).
// - opactivity: drops all SECTION cards (hotel/rentcar/equity/airport/operation/sns).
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
    while (pos < buf.length && shift <= 63) {
      const byte = buf[pos++];
      value += (byte & 0x7f) * Math.pow(2, shift);
      if ((byte & 0x80) === 0) {
        return { value: value, next: pos };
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

  function toLatin1(buf) {
    let s = '';
    const chunk = 4096;
    for (let i = 0; i < buf.length; i += chunk) {
      s += String.fromCharCode.apply(null, buf.subarray(i, Math.min(i + chunk, buf.length)));
    }
    return s;
  }

  function getOne(fields, field) {
    for (const f of fields) {
      if (f.field === field && f.wire === 2) return f;
    }
    return null;
  }

  // A field-8 sub-card: parse its inner field 7 JSON payload.
  function readF8CardJson(buf) {
    try {
      const itemFields = parseFields(buf);
      const jsonField = getOne(itemFields, 7);
      if (!jsonField) return null;
      return JSON.parse(toLatin1(jsonField.value));
    } catch (e) {
      return null;
    }
  }

  function shouldDropUmehomeCard(card) {
    if (!card) return false;
    if (card.trackName === 'advert') return true;
    if (typeof card.serviceTrack === 'string' && card.serviceTrack.indexOf('advert_') === 0) return true;
    if (card.cardType === 'SECTION' &&
        (card.department === 'operation' || card.department === 'air')) {
      return true;
    }
    return false;
  }

  // A field-5 group can hold several repeated field-8 sub-cards
  // (e.g. 航班服务 + 本地出行 + 特色功能 + 展开全部服务).
  // Filter each sub-card instead of looking only at the first one.
  function filterUmehomeGroup(field) {
    let groupFields;
    try {
      groupFields = parseFields(field.value);
    } catch (e) {
      return field;
    }
    const kept = [];
    let f8Total = 0;
    let f8Kept = 0;
    let changed = false;
    for (const f of groupFields) {
      if (f.field === 8 && f.wire === 2) {
        f8Total++;
        const card = readF8CardJson(f.value);
        if (shouldDropUmehomeCard(card)) {
          removed++;
          changed = true;
          continue;
        }
        f8Kept++;
      }
      kept.push(f);
    }
    if (f8Total > 0 && f8Kept === 0) {
      return null;
    }
    if (changed) {
      return { field: field.field, wire: field.wire, value: encodeFields(kept) };
    }
    return field;
  }

  function isOpactivityCardDrop(field) {
    if (field.field !== 8 || field.wire !== 2) return false;
    try {
      const itemFields = parseFields(field.value);
      const jsonField = getOne(itemFields, 7);
      if (!jsonField) return false;
      const card = JSON.parse(toLatin1(jsonField.value));
      return !!(card && card.cardType === 'SECTION');
    } catch (e) {
      return false;
    }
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
    if (f2) {
      // umehome: f7.f1.f2.f5[] cards
      const f2Fields = parseFields(f2.value);
      const kept = [];
      for (const f of f2Fields) {
        if (f.field === 5 && f.wire === 2) {
          const filtered = filterUmehomeGroup(f);
          if (filtered === null) {
            continue;
          }
          kept.push(filtered);
          continue;
        }
        kept.push(f);
      }
      if (removed > 0) {
        f2.value = encodeFields(kept);
        f1.value = encodeFields(f1Fields);
        f7.value = encodeFields(f7Fields);
      }
    } else {
      // opactivity: f7.f1.f1.f5 container with f8[] SECTION cards
      const f1b = getOne(f1Fields, 1);
      if (!f1b) throw new Error('no f7.f1.f1');
      const f1bFields = parseFields(f1b.value);
      const f5 = getOne(f1bFields, 5);
      if (!f5) throw new Error('no f7.f1.f1.f5');
      const container = parseFields(f5.value);
      const kept = [];
      for (const f of container) {
        if (isOpactivityCardDrop(f)) {
          removed++;
          continue;
        }
        kept.push(f);
      }
      if (removed > 0) {
        f5.value = encodeFields(kept);
        f1b.value = encodeFields(f1bFields);
        f1.value = encodeFields(f1Fields);
        f7.value = encodeFields(f7Fields);
      }
    }

    if (removed === 0) {
      $done({});
      return;
    }

    const result = encodeFields(outer);
    $done({ body: result });
  } catch (e) {
    // Fail open: leave the response untouched if the layout changes.
    $done({});
  }
})();
