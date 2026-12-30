// Remove Umetrip ad / operation promotion cards from the native gateway responses.
// - umehome: drops advert cards and operation/air promotion SECTION cards
//   (keeps functional sections such as 航班服务).
// - opactivity: drops all SECTION cards (hotel/rentcar/equity/airport/operation/sns).
// - appmsg: drops the 运营中心弹窗 (startup anniversary popup) item.
// - airticket: drops the 航司活动专区 group and the whole top banner/carousel
//   group (keeps 航司推荐特价机票, 航空公司专区 and the search area).
// - hotel: drops the top banner group, the 双旦 coupon banner response and
//   the 低价专区/机场酒店/酒店榜单 cards (keeps search, 运营气泡, 品牌酒店馆, 北京住哪儿).
// - car: drops the 超值优惠 block and the home banner list (keeps 取还车查询/优惠中心/我的订单);
//   on the 接送机 page (codes 1090242/1090243) drops the whole top ad carousel group
//   (优享经济/头部运营位, 1090243 keeps the normal 打车普通版头图), the whole bottom promo
//   banner group (停泊车/热门活动/接送站), and the 购套餐省 package ad cards (keeps icons, coupons, orders).
// - airport detail (umerp code=1030014): drops the whole dedicated 机场专区banner ad group
//   (电影旅游季 + 机场差旅/企业差旅 etc; keeps 运行统计/天气/航班雷达 etc).
// - visa service page (hotel code=9350101): drops the whole mid-page carousel ad group
//   (groupId 10572 / groupStyle 1260: 公证认证 + rotating insurance/license/service ads;
//   keeps header images, country tabs, FAQ and bottom entry).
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

  // 运营中心弹窗（appmsg code=1420002）：f7.f1 下重复 field1 为弹窗项，
  // field4 是弹窗标题（如「运营中心弹窗」），field5 里 field8.field7 的 JSON
  // 带跳转地址（周年庆为 opactivity.umetrip.com/app/special-area-web/#/anniversary）。
  function isAppmsgPopupDrop(field) {
    if (field.field !== 1 || field.wire !== 2) return false;
    let itemFields;
    try {
      itemFields = parseFields(field.value);
    } catch (e) {
      return false;
    }
    const title = getStringField(itemFields, 4);
    if (title === '运营中心弹窗') return true;
    try {
      const f5 = getOne(itemFields, 5);
      if (f5) {
        const f5Fields = parseFields(f5.value);
        const f8 = getOne(f5Fields, 8);
        if (f8) {
          const f8Fields = parseFields(f8.value);
          const jsonField = getOne(f8Fields, 7);
          if (jsonField) {
            const txt = toLatin1(jsonField.value);
            if (txt.indexOf('special-area-web') >= 0 && txt.indexOf('anniversary') >= 0) return true;
          }
        }
      }
    } catch (e) {
      // ignore and keep
    }
    return false;
  }

  function getAppmsgPopupOpactionId(field) {
    try {
      const itemFields = parseFields(field.value);
      const f5 = getOne(itemFields, 5);
      if (!f5) return null;
      const f5Fields = parseFields(f5.value);
      const f8 = getOne(f5Fields, 8);
      if (!f8) return null;
      const f8Fields = parseFields(f8.value);
      const jsonField = getOne(f8Fields, 7);
      if (!jsonField) return null;
      const card = JSON.parse(toLatin1(jsonField.value));
      if (card && card.trackParam && card.trackParam.opaction_id !== undefined) {
        return String(card.trackParam.opaction_id);
      }
    } catch (e) {
      // ignore
    }
    return null;
  }

  function stripAppmsgPopups(f1Fields) {
    const kept = [];
    const droppedIds = {};
    let droppedAny = false;
    for (const f of f1Fields) {
      if (f.field === 1 && f.wire === 2 && isAppmsgPopupDrop(f)) {
        const id = getAppmsgPopupOpactionId(f);
        if (id) droppedIds[id] = true;
        droppedAny = true;
        removed++;
        continue;
      }
      kept.push(f);
    }
    if (!droppedAny) return encodeFields(kept);
    // 同时移除指向同一 opaction_id 的配套记录（f2/f3）
    const finalKept = [];
    for (const f of kept) {
      if ((f.field === 2 || f.field === 3) && f.wire === 2) {
        try {
          const metaFields = parseFields(f.value);
          const id = getStringField(metaFields, 2);
          if (id && droppedIds[id]) {
            removed++;
            continue;
          }
        } catch (e) {
          // keep
        }
      }
      finalKept.push(f);
    }
    return encodeFields(finalKept);
  }


  function utf8Decode(buf) {
    let s = '';
    let i = 0;
    while (i < buf.length) {
      const b = buf[i++];
      if (b < 0x80) {
        s += String.fromCharCode(b);
      } else if (b >= 0xc0 && b < 0xe0) {
        s += String.fromCharCode(((b & 0x1f) << 6) | (buf[i++] & 0x3f));
      } else if (b >= 0xe0 && b < 0xf0) {
        s += String.fromCharCode(((b & 0x0f) << 12) | ((buf[i++] & 0x3f) << 6) | (buf[i++] & 0x3f));
      } else {
        const cp = ((b & 0x07) << 18) | ((buf[i++] & 0x3f) << 12) | ((buf[i++] & 0x3f) << 6) | (buf[i++] & 0x3f);
        if (String.fromCodePoint) {
          s += String.fromCodePoint(cp);
        } else {
          s += String.fromCharCode(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff));
        }
      }
    }
    return s;
  }

  function utf8Encode(str) {
    const bytes = [];
    for (let i = 0; i < str.length; i++) {
      let cp = str.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
        const low = str.charCodeAt(i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
          i++;
        }
      }
      if (cp < 0x80) {
        bytes.push(cp);
      } else if (cp < 0x800) {
        bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      } else if (cp < 0x10000) {
        bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else {
        bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      }
    }
    return Uint8Array.from(bytes);
  }

  function getStringField(fields, field) {
    const f = getOne(fields, field);
    if (!f) return null;
    try {
      return utf8Decode(f.value);
    } catch (e) {
      return null;
    }
  }

  function readOuterCode(fields) {
    const f = getOne(fields, 5);
    if (!f) return null;
    try {
      return toLatin1(f.value);
    } catch (e) {
      return null;
    }
  }

  // 动态页（umeflightstatus code=1060060）：f7.f1 下 field1 为卡片组，
  // field3 为 tab 标题（热门/风景榜/准点榜/到达榜）。整块卡片区移除。
  function stripFlightStatusCards(f1Fields) {
    const kept = [];
    for (const f of f1Fields) {
      if (f.field === 1 || f.field === 3) {
        removed++;
        continue;
      }
      kept.push(f);
    }
    return encodeFields(kept);
  }

  // 经验页（sns code=1430124）：f7.f1 下 field15 为板块（今日热议/本地聊天室/帮帮），
  // field16 为卡片（旅途云听/云上书城/达人精选）。按标题精确删除；
  // 删除「今日热议」「本地聊天室」「帮帮」整个板块，保留经验/讨论 tab 等其它字段。
  function stripGreenBookCards(f1Fields) {
    const dropSection15 = { '今日热议': true, '本地聊天室': true, '帮帮': true };
    const dropCard16 = { '旅途云听': true, '云上书城': true, '达人精选': true };
    const kept = [];
    for (const f of f1Fields) {
      if ((f.field === 15 || f.field === 16) && f.wire === 2) {
        let title = null;
        try {
          title = getStringField(parseFields(f.value), 1);
        } catch (e) {
          title = null;
        }
        if (f.field === 15 && title && dropSection15[title]) {
          removed++;
          continue;
        }
        if (f.field === 16 && title && dropCard16[title]) {
          removed++;
          continue;
        }
      }
      kept.push(f);
    }
    return encodeFields(kept);
  }


  function jsonHasCaption(node, captions) {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.caption === 'string' && captions[node.caption]) return true;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (jsonHasCaption(item, captions)) return true;
      }
      return false;
    }
    for (const k in node) {
      if (Object.prototype.hasOwnProperty.call(node, k) && jsonHasCaption(node[k], captions)) {
        return true;
      }
    }
    return false;
  }

  // 我的页（umerp code=1100001）：f7.f1.field11 是「我的页面（26.7新版）」配置，
  // 其下重复 field5 为各卡片；field8 内 field3 是卡片名，field7 是卡片 JSON。
  // 删除：礼金中心、票券权益、以及含 特价专区/买三送一/一元惊喜 的底部运营位。
  function stripProfilePageCards(f1Fields) {
    const dropTitles = {
      '礼金中心': true,
      '票券权益': true,
      '个人中心_含一元惊喜底部运营位': true
    };
    const dropCaptions = {
      '特价专区': true,
      '买三送一': true,
      '一元惊喜': true
    };
    for (const f of f1Fields) {
      if (f.field !== 11 || f.wire !== 2) continue;
      let f11Fields;
      try {
        f11Fields = parseFields(f.value);
      } catch (e) {
        continue;
      }
      const kept = [];
      let changed = false;
      for (const card of f11Fields) {
        if (card.field !== 5 || card.wire !== 2) {
          kept.push(card);
          continue;
        }
        let drop = false;
        try {
          const cardFields = parseFields(card.value);
          const f8 = getOne(cardFields, 8);
          if (f8) {
            const inner = parseFields(f8.value);
            const title = getStringField(inner, 3);
            if (title && dropTitles[title]) {
              drop = true;
            } else {
              const jsonField = getOne(inner, 7);
              if (jsonField) {
                const cardJson = JSON.parse(toLatin1(jsonField.value));
                if (jsonHasCaption(cardJson, dropCaptions)) {
                  drop = true;
                }
              }
            }
          }
        } catch (e) {
          drop = false;
        }
        if (drop) {
          removed++;
          changed = true;
          continue;
        }
        kept.push(card);
      }
      if (changed) {
        f.value = encodeFields(kept);
      }
    }
    return f1Fields;
  }

  // 机票大搜页（airticket code=1211001）：f7.f1.field24 是「机票大搜页_weex」页面配置，
  // 其下重复 field5 为各模块分组：field4 为分组标题（如「航司活动专区」「航司推荐特价机票」），
  // 分组内重复 field8 为卡片：field3 为卡片标题（如顶部 banner 帧「跨年出行季」）。
  // 顶部滚动广告位由两组 banner 分组构成：主轮播组（field37 = ADVERT，含「广告位-机票顶部banner」
  // 帧与活动卡「跨年出行季」）以及单帧兜底组（全部卡片均为「广告位-机票顶部banner」）。
  // 按整个分组删除，避免只删一张后同组其它 banner 滚动露出；同时删除标题为「航司活动专区」的整个分组。
  // 保留「航司推荐特价机票」「航空公司专区」等功能分组，以及其它非顶部 banner（如国际banner兜底）。
  function isAirticketTopBannerGroup(gf) {
    const cardTitles = [];
    for (const f of gf) {
      if (f.field === 8 && f.wire === 2) {
        let title = null;
        try {
          title = getStringField(parseFields(f.value), 3);
        } catch (e) {
          title = null;
        }
        if (title) cardTitles.push(title);
      }
    }
    if (cardTitles.length === 0) return false;
    const hasTopBannerFrame = cardTitles.some(function (t) {
      return t.indexOf('机票顶部banner') >= 0;
    });
    const hasCampaignBanner = cardTitles.some(function (t) {
      return t === '跨年出行季';
    });
    const isAdvertGroup = getStringField(gf, 37) === 'ADVERT';
    if (isAdvertGroup && (hasTopBannerFrame || hasCampaignBanner)) return true;
    const allTopBannerFrames = cardTitles.every(function (t) {
      return t.indexOf('机票顶部banner') >= 0;
    });
    return allTopBannerFrames;
  }

  function stripAirticketHome(f1Fields) {
    const f24 = getOne(f1Fields, 24);
    if (!f24) return;
    let f24Fields;
    try {
      f24Fields = parseFields(f24.value);
    } catch (e) {
      return;
    }
    const keptGroups = [];
    let changed = false;
    for (const g of f24Fields) {
      if (g.field !== 5 || g.wire !== 2) {
        keptGroups.push(g);
        continue;
      }
      let gf;
      try {
        gf = parseFields(g.value);
      } catch (e) {
        keptGroups.push(g);
        continue;
      }
      const groupTitle = getStringField(gf, 4);
      if (groupTitle === '航司活动专区' || isAirticketTopBannerGroup(gf)) {
        removed++;
        changed = true;
        continue;
      }
      keptGroups.push(g);
    }
    if (changed) {
      f24.value = encodeFields(keptGroups);
    }
  }

  // 酒店首页（hotel code=2240901）：f7.f1.field1 是页面配置 JSON（groupList）。
  // 顶部横幅为 groupId 10550 的 banner 分组（酒店首页banner...）；另 f7.f1.field11 是顶部城市活动横幅 JSON 数组
  // （如「蜀里安逸票享天府」entry=sichuan1_operation_hotel / opactivity city-activity-h5 /home/sichuan），按条目剔除。
  // 底部卡片按 serviceId/跳转页精准删除：
  // 低价专区(2591)、机场酒店两张(2493 最佳机场卡片 / 1850 酒店首页机场卡片)、酒店榜单(2821 口碑榜 wordOfMouth)。
  // 保留：酒店首页运营气泡、品牌酒店馆、北京住哪儿等正常内容。
  function isHotelDropCard(card) {
    if (!card) return false;
    const sid = card.serviceId;
    if (sid === 2591 || sid === 2493 || sid === 1850 || sid === 2821) return true;
    const name = card.serviceName || '';
    if (name === '低价专区' || name === '最佳机场卡片' || name === '酒店首页机场卡片' || name === '口碑榜') return true;
    const jd = card.jsonData || {};
    const jname = jd.serviceName || '';
    if (jname === '机场周边酒店' || jname === '航班出行必住') return true;
    const wp = (jd.parameter && jd.parameter.weexParams) || {};
    const entry = wp.jsBundleEntry || '';
    if (entry === 'hotelOperation/pages/airportHotel/entry.js') return true;
    if (entry === 'hotelWeex/pages/wordOfMouth/entry.js') return true;
    if (entry === 'hotelWeex/pages/rockBottomPrices/entry.js') return true;
    return false;
  }

  function isHotelTopBannerGroup(group) {
    if (!group) return false;
    if (group.groupId === 10550) return true;
    const cards = group.cardList || [];
    if (cards.length === 0) return false;
    return cards.every(function (c) {
      return typeof c.serviceName === 'string' && c.serviceName.indexOf('酒店首页banner') >= 0;
    });
  }

  function stripHotelHome(f1Fields) {
    const f = getOne(f1Fields, 1);
    if (f) {
      let cfg = null;
      try {
        cfg = JSON.parse(utf8Decode(f.value));
      } catch (e) {
        cfg = null;
      }
      if (cfg && Array.isArray(cfg.groupList)) {
        const keptGroups = [];
        let changed = false;
        for (const group of cfg.groupList) {
          if (isHotelTopBannerGroup(group)) {
            removed++;
            changed = true;
            continue;
          }
          const keptCards = [];
          for (const card of (group.cardList || [])) {
            if (isHotelDropCard(card)) {
              removed++;
              changed = true;
              continue;
            }
            keptCards.push(card);
          }
          if (keptCards.length === 0) {
            if (group.cardList && group.cardList.length > 0) changed = true;
            continue;
          }
          if (keptCards.length !== (group.cardList || []).length) {
            group.cardList = keptCards;
          }
          keptGroups.push(group);
        }
        if (changed) {
          cfg.groupList = keptGroups;
          f.value = utf8Encode(JSON.stringify(cfg));
        }
      }
    }
    // f7.f1.field12 是三张底部卡片的图片配置数组（低价专区/机场酒店/酒店榜单）：
    // 按跳转 weex 页面删除对应项。
    const f12 = getOne(f1Fields, 12);
    if (f12) {
      let arr = null;
      try {
        arr = JSON.parse(utf8Decode(f12.value));
      } catch (e) {
        arr = null;
      }
      if (Array.isArray(arr)) {
        const kept12 = [];
        let changed12 = false;
        for (const item of arr) {
          const wp = (item && item.parameter && item.parameter.weexParams) || {};
          const entry = wp.jsBundleEntry || '';
          const sp = (item && item.parameter && item.parameter.sessionParams) || '';
          const drop = entry.indexOf('rockBottomPrices') >= 0 ||
            entry.indexOf('airportHotel') >= 0 ||
            entry.indexOf('wordOfMouth') >= 0 ||
            sp.indexOf('index_operations_Lowprice') >= 0 ||
            sp.indexOf('Ranking_1') >= 0;
          if (drop) {
            removed++;
            changed12 = true;
            continue;
          }
          kept12.push(item);
        }
        if (changed12) {
          f12.value = utf8Encode(JSON.stringify(kept12));
        }
      }
    }
    // f7.f1.field11 顶部城市活动横幅（蜀里安逸等）：按 sessionParams/url 剔除对应条目；删空后去掉整个字段。
    let dropField11 = false;
    const f11 = getOne(f1Fields, 11);
    if (f11) {
      let arr11 = null;
      try {
        arr11 = JSON.parse(utf8Decode(f11.value));
      } catch (e) {
        arr11 = null;
      }
      if (Array.isArray(arr11)) {
        const kept11 = [];
        let changed11 = false;
        for (const item of arr11) {
          const param = (item && item.parameter) || {};
          const sp = param.sessionParams || '';
          const url = param.url || '';
          const drop = sp.indexOf('sichuan1_operation_hotel') >= 0 ||
            url.indexOf('/home/sichuan') >= 0 ||
            url.indexOf('city-activity-h5') >= 0;
          if (drop) {
            removed++;
            changed11 = true;
            continue;
          }
          kept11.push(item);
        }
        if (changed11) {
          if (kept11.length === 0) {
            dropField11 = true;
          } else {
            f11.value = utf8Encode(JSON.stringify(kept11));
          }
        }
      }
    }
    if (dropField11) {
      return f1Fields.filter(function (x) { return !(x.field === 11 && x.wire === 2); });
    }
    return f1Fields;
  }

  // 一站式签证服务页（hotel code=9350101，pageName 签证首页）：f7.f1.field4 是页面配置 JSON（groupList）。
  // 唯一分组 groupId=10572 / groupStyle=1260 是中部滚动广告位（公证认证 / 保险 / 驾驶执照 / 客服 轮播），
  // 按广告位整组删除，后续轮换的其它广告也不再露出；保留 field1 头图、field2 国家选项卡、
  // field3 常见签证问题、field5 底部入口等正常内容。
  function stripVisaHome(f1Fields) {
    const f4 = getOne(f1Fields, 4);
    if (!f4) return f1Fields;
    let cfg = null;
    try {
      cfg = JSON.parse(utf8Decode(f4.value));
    } catch (e) {
      cfg = null;
    }
    if (!cfg || !Array.isArray(cfg.groupList)) return f1Fields;
    if (cfg.pageName !== '签证首页' && cfg.pageId !== 1990011) return f1Fields;
    const keptGroups = [];
    let changed = false;
    for (const group of cfg.groupList) {
      if (group && (group.groupId === 10572 || group.groupStyle === 1260)) {
        removed++;
        changed = true;
        continue;
      }
      keptGroups.push(group);
    }
    if (changed) {
      cfg.groupList = keptGroups;
      f4.value = utf8Encode(JSON.stringify(cfg));
    }
    return f1Fields;
  }

  // 酒店底部「城市超值酒店」整块（hotel code=2240539）：f7.f1.field1 是页面内容 message，
  // 首字段为标题（如「南京超值酒店」），重复 field4 为横排酒店卡片。
  // 命中标题含「超值酒店」时移除整个 field1，保留 10000/10001 状态字段（空响应即该形态）。
  function stripHotelSpecialDeals(f1Fields) {
    return f1Fields.filter(function (f) {
      if (f.field !== 1 || f.wire !== 2) return true;
      let pageFields;
      try {
        pageFields = parseFields(f.value);
      } catch (e) {
        return true;
      }
      const title = getStringField(pageFields, 1) || '';
      if (title.indexOf('超值酒店') >= 0) {
        removed++;
        return false;
      }
      return true;
    });
  }

  // 租车首页（car code=1173001）：f7.f1 下
  // field13 = 「超值优惠」优惠券整块（下单可享平台直降优惠）；
  // field14.field5 为首页 banner 列表（头图服务保障 + 热门活动接送机 banner），全部移除。
  // 保留取还车查询、我的订单、优惠中心、最近行程等字段。
  function stripRentcarHome(f1Fields) {
    const kept = [];
    for (const f of f1Fields) {
      if (f.field === 13 && f.wire === 2) {
        removed++;
        continue;
      }
      if (f.field === 14 && f.wire === 2) {
        let f14Fields;
        try {
          f14Fields = parseFields(f.value);
        } catch (e) {
          kept.push(f);
          continue;
        }
        const keptBanners = [];
        let changed = false;
        for (const b of f14Fields) {
          if (b.field === 5 && b.wire === 2) {
            removed++;
            changed = true;
            continue;
          }
          keptBanners.push(b);
        }
        if (changed) {
          f.value = encodeFields(keptBanners);
        }
      }
      kept.push(f);
    }
    return kept;
  }

  // 机场详情页（umerp code=1030014）：f7.f1.field9 为机场专区页配置（field3=1030101），
  // 其下重复 field5 为模块分组（field32=SERVICE/MOVIE），分组内重复 field8 为卡片：
  // field3 是卡片标题，field7 是卡片 JSON（parameter.url / serviceName）。
  // 中部滚动横幅广告位是一个专用分组：field32=MOVIE、分组标题(field4)为空、组内卡片全部是
  // 「xxx_机场专区banner / xxx-机场专区banner」（电影旅游季、机场差旅/企业差旅、后续轮播活动）。
  // 整组删除该广告位；保留实时民航数据分组（field4=实时民航数据，航班雷达/民航看板，field32 同为 MOVIE）、
  // 机场大屏、功能图标、运行统计、天气信息、预计旅客量、机场贵宾厅等。
  function getCardTitleSafe(buf) {
    try {
      return getStringField(parseFields(buf), 3) || '';
    } catch (e) {
      return '';
    }
  }

  function isAirportBannerAdGroup(gf) {
    if ((getStringField(gf, 32) || '') !== 'MOVIE') return false;
    if ((getStringField(gf, 4) || '') !== '') return false;
    const titles = [];
    for (const f of gf) {
      if (f.field === 8 && f.wire === 2) {
        const t = getCardTitleSafe(f.value);
        if (t) titles.push(t);
      }
    }
    if (!titles.length) return false;
    return titles.every((t) => t.toLowerCase().indexOf('banner') >= 0);
  }

  function isAirportMovieBannerCard(buf) {
    let cardFields;
    try {
      cardFields = parseFields(buf);
    } catch (e) {
      return false;
    }
    const title = getStringField(cardFields, 3) || '';
    if (title.indexOf('电影旅游季') >= 0) return true;
    const jsonField = getOne(cardFields, 7);
    if (!jsonField) return false;
    try {
      const card = JSON.parse(utf8Decode(jsonField.value));
      const param = (card && card.parameter) || {};
      const url = String(param.url || '');
      const wp = param.weexParams || {};
      const names = String((card && card.serviceName) || '') + '|' + String(wp.serviceName || '');
      if (url.indexOf('movie-travel-season') >= 0) return true;
      if (names.indexOf('中国电影旅游季') >= 0) return true;
    } catch (e) {
      return false;
    }
    return false;
  }

  function stripAirportDetail(f1Fields) {
    const f9 = getOne(f1Fields, 9);
    if (!f9) return;
    let f9Fields;
    try {
      f9Fields = parseFields(f9.value);
    } catch (e) {
      return;
    }
    const keptGroups = [];
    let changed = false;
    for (const g of f9Fields) {
      if (g.field !== 5 || g.wire !== 2) {
        keptGroups.push(g);
        continue;
      }
      let gf;
      try {
        gf = parseFields(g.value);
      } catch (e) {
        keptGroups.push(g);
        continue;
      }
      if (isAirportBannerAdGroup(gf)) {
        for (const f of gf) if (f.field === 8 && f.wire === 2) removed++;
        changed = true;
        continue;
      }
      const keptG = [];
      let f8Total = 0;
      let f8Kept = 0;
      let groupChanged = false;
      for (const f of gf) {
        if (f.field === 8 && f.wire === 2) {
          f8Total++;
          if (isAirportMovieBannerCard(f.value)) {
            removed++;
            changed = true;
            groupChanged = true;
            continue;
          }
          f8Kept++;
        }
        keptG.push(f);
      }
      if (f8Total > 0 && f8Kept === 0) {
        changed = true;
        continue;
      }
      if (groupChanged) {
        g.value = encodeFields(keptG);
      }
      keptGroups.push(g);
    }
    if (changed) {
      f9.value = encodeFields(keptGroups);
    }
  }

  // 接送机页（car code=1090242 wrapper=f1.field4；1090243 wrapper=f1.field5）：
  // wrapper 下 field3 为页面码（1093012 / 109012），重复 field5 为分组，分组内重复 field8 为卡片
  // （field3 标题、field7 JSON：parameter.url/weexParams、serviceName 等）。
  // 整组删除两个广告位（避免轮播换一张广告又露出来）：
  // ① 顶部广告轮播分组（1090242 group0：接送机首页顶部广告位-优享经济 x2 + 新接送机首页头部运营位1/2；
  //    1090243 该组还含正常的 打车普通版头图，故只删组内广告卡、保留头图）
  // ② 底部活动 banner 分组（停泊车竖banner + 接送机热门活动banner4/接送站等；1090242 group3 / 1090243 group2）
  // 另删底部「购套餐省」套餐广告卡；保留 12张优惠券提示、接机/送机查询、图标行
  // （机场大巴/顺风车/火车站接送/机场停车/包车/租车）、接送机服务承诺（普通会员保障 banner）、
  // 优惠中心/发票中心/我的订单等。
  function isCarTopAdGroup(gf) {
    const titles = [];
    for (const f of gf) if (f.field === 8 && f.wire === 2) titles.push(getCardTitleSafe(f.value));
    if (!titles.length) return false;
    const isTopAd = (t) => t.indexOf('接送机首页顶部广告位') >= 0 || t.indexOf('新接送机首页头部运营位') >= 0;
    return titles.every(isTopAd);
  }

  function isCarBottomPromoGroup(gf) {
    const titles = [];
    for (const f of gf) if (f.field === 8 && f.wire === 2) titles.push(getCardTitleSafe(f.value));
    if (!titles.length) return false;
    if (!titles.every((t) => t.toLowerCase().indexOf('banner') >= 0)) return false;
    return titles.some((t) => t.indexOf('热门活动banner') >= 0 || t.indexOf('停泊车竖banner') >= 0);
  }

  function isCarTransferDropCard(buf) {
    let cardFields;
    try {
      cardFields = parseFields(buf);
    } catch (e) {
      return false;
    }
    const title = getStringField(cardFields, 3) || '';
    let card = null;
    const jsonField = getOne(cardFields, 7);
    if (jsonField) {
      try {
        card = JSON.parse(utf8Decode(jsonField.value));
      } catch (e) {
        card = null;
      }
    }
    const param = (card && card.parameter) || {};
    const url = String(param.url || '');
    const wp = param.weexParams || {};
    const entry = String(wp.jsBundleEntry || '');
    const adImg = String((card && (card.adImg || card.icon)) || '');
    const serviceName = String((card && card.serviceName) || '');
    const weexServiceName = String(wp.serviceName || '');
    // ① 顶部滚动横幅广告「首选接送机 优享经济型」/ 头部运营位（不能误伤正常的 打车普通版头图）
    if (title.indexOf('接送机首页顶部广告位') >= 0) return true;
    if (title.indexOf('新接送机首页头部运营位') >= 0) return true;
    if (url.indexOf('pickupSpecialService') >= 0 && url.indexOf('enjoyment') >= 0) return true;
    // ② 底部活动 banner 广告（不能只按 entry 判断，图标行的「接送机/打车首页-接送站入口/停泊车」同 entry）
    if (title.indexOf('热门活动banner') >= 0) return true;
    if (title.indexOf('停泊车竖banner') >= 0) return true;
    if (title === '接送机首页-停泊车竖banner') return true;
    if (adImg.indexOf('5372,6d0485ff32dd5cc5') >= 0) return true;
    // ③ 底部套餐广告块「购套餐省30元」「购套餐省17.1元」（同组其余 购套餐省xx 同类广告卡一并移除，
    //    避免删掉两张后同组剩余套餐广告顶上来；只删服务名以「购套餐省」开头的卡片）
    if (serviceName.indexOf('购套餐省') === 0) return true;
    if (weexServiceName.indexOf('购套餐省') === 0) return true;
    if (title.indexOf('新接送机底部套餐') === 0) return true;
    return false;
  }

  function stripCarTransferPage(f1Fields, wrapperField) {
    const wrap = getOne(f1Fields, wrapperField);
    if (!wrap) return;
    let wf;
    try {
      wf = parseFields(wrap.value);
    } catch (e) {
      return;
    }
    const keptGroups = [];
    let changed = false;
    for (const g of wf) {
      if (g.field !== 5 || g.wire !== 2) {
        keptGroups.push(g);
        continue;
      }
      let gf;
      try {
        gf = parseFields(g.value);
      } catch (e) {
        keptGroups.push(g);
        continue;
      }
      if (isCarTopAdGroup(gf) || isCarBottomPromoGroup(gf)) {
        for (const f of gf) if (f.field === 8 && f.wire === 2) removed++;
        changed = true;
        continue;
      }
      const keptG = [];
      let f8Total = 0;
      let f8Kept = 0;
      let groupChanged = false;
      for (const f of gf) {
        if (f.field === 8 && f.wire === 2) {
          f8Total++;
          if (isCarTransferDropCard(f.value)) {
            removed++;
            changed = true;
            groupChanged = true;
            continue;
          }
          f8Kept++;
        }
        keptG.push(f);
      }
      if (f8Total > 0 && f8Kept === 0) {
        changed = true;
        continue;
      }
      if (groupChanged) {
        g.value = encodeFields(keptG);
      }
      keptGroups.push(g);
    }
    if (changed) {
      wrap.value = encodeFields(keptGroups);
    }
  }

  let removed = 0;
  try {
    const outer = parseFields(input);
    const outerCode = readOuterCode(outer);
    const f7 = getOne(outer, 7);
    if (!f7) throw new Error('no f7');
    const f7Fields = parseFields(f7.value);
    const f1 = getOne(f7Fields, 1);
    if (!f1) throw new Error('no f7.f1');
    let f1Fields = parseFields(f1.value);

    if (outerCode === '1030014') {
      // 机场详情页：只删「电影旅游季」滚动横幅卡片
      stripAirportDetail(f1Fields);
      if (removed > 0) {
        f1.value = encodeFields(f1Fields);
        f7.value = encodeFields(f7Fields);
      }
    } else if (outerCode === '1090242' || outerCode === '1090243') {
      // 接送机页：顶部「首选接送机」横幅 + 底部「官方机场停车」+「购套餐省30元/17.1元」
      stripCarTransferPage(f1Fields, outerCode === '1090242' ? 4 : 5);
      if (removed > 0) {
        f1.value = encodeFields(f1Fields);
        f7.value = encodeFields(f7Fields);
      }
    } else if (outerCode === '1060060') {
      // 动态页卡片
      f1.value = stripFlightStatusCards(f1Fields);
      f7.value = encodeFields(f7Fields);
    } else if (outerCode === '1430124') {
      // 经验页卡片
      f1.value = stripGreenBookCards(f1Fields);
      f7.value = encodeFields(f7Fields);
    } else if (outerCode === '1100001') {
      // 我的页卡片
      f1Fields = stripProfilePageCards(f1Fields);
      f1.value = encodeFields(f1Fields);
      f7.value = encodeFields(f7Fields);
    } else if (outerCode === '1420002') {
      // 通知中心/运营中心弹窗（appmsg）
      f1.value = stripAppmsgPopups(f1Fields);
      f7.value = encodeFields(f7Fields);
    } else if (outerCode === '1211001') {
      // 机票大搜页（airticket）：顶部整个滚动 banner 分组 + 中部「航司活动专区」分组
      stripAirticketHome(f1Fields);
      if (removed > 0) {
        f1.value = encodeFields(f1Fields);
        f7.value = encodeFields(f7Fields);
      }
    } else if (outerCode === '2240901') {
      // 酒店首页配置：顶部 banner 分组 + 顶部城市活动横幅 + 低价专区/机场酒店/酒店榜单卡片
      f1Fields = stripHotelHome(f1Fields);
      if (removed > 0) {
        f1.value = encodeFields(f1Fields);
        f7.value = encodeFields(f7Fields);
      }
    } else if (outerCode === '2240539') {
      // 酒店底部「城市超值酒店」整块推荐（如「南京超值酒店」）
      const keptHotelDeals = stripHotelSpecialDeals(f1Fields);
      if (removed > 0) {
        f1.value = encodeFields(keptHotelDeals);
        f7.value = encodeFields(f7Fields);
      }
    } else if (outerCode === '2240145') {
      // 酒店底部「双旦好礼·双旦出行住好房」优惠券横幅：清空该响应体
      f1.value = encodeFields([]);
      removed++;
      f7.value = encodeFields(f7Fields);
    } else if (outerCode === '9350101') {
      // 一站式签证服务页：中部「公证认证」滚动广告位整组删除
      f1Fields = stripVisaHome(f1Fields);
      if (removed > 0) {
        f1.value = encodeFields(f1Fields);
        f7.value = encodeFields(f7Fields);
      }
    } else if (outerCode === '1173001') {
      // 租车首页：超值优惠整块 + 顶部/接送机 banner
      const keptCar = stripRentcarHome(f1Fields);
      if (removed > 0) {
        f1.value = encodeFields(keptCar);
        f7.value = encodeFields(f7Fields);
      }
    } else if (outerCode === '1000002' || outerCode === '1430155') {
      // 首页（umehome code=1000002）/ 运营位（opactivity code=1430155）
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
