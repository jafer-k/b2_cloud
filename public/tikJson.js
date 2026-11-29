const tikJsonToB2 = (function () {
  'use strict';

  const USER_ID_PATH = ['Profile And Settings', 'Profile Info', 'ProfileMap', 'userName'];

  function parseJSON(input) {
    if (input === null || input === undefined) throw new Error('input is null or undefined');
    if (typeof input === 'object') return input;
    if (typeof input !== 'string') throw new Error('input must be a JSON string or object');
    const t = input.trim();
    if (!t) throw new Error('input is empty');
    return JSON.parse(t);
  }

  function extractVideoList(input) {
    const p = parseJSON(input);
    if (Array.isArray(p)) return p;
    const l = p && p.Post && p.Post.Posts && p.Post.Posts.VideoList;
    if (Array.isArray(l)) return l;
    throw new Error('"Post.Posts.VideoList" not found or not an array');
  }

  function sortByLikes(input) {
    return extractVideoList(input).slice().sort(
      (a, b) => (Number(b.Likes) || 0) - (Number(a.Likes) || 0)
    );
  }

  function getUserId(input) {
    let cur;
    try { cur = parseJSON(input); } catch { return null; }
    for (const key of USER_ID_PATH) {
      if (cur === null || cur === undefined) return null;
      if (typeof cur !== 'object' || Array.isArray(cur)) return null;
      if (!Object.prototype.hasOwnProperty.call(cur, key)) return null;
      cur = cur[key];
    }
    return (typeof cur === 'string' || typeof cur === 'number') ? String(cur) : null;
  }

  // ---------------------------------------------------------------------------
  // Shared URL-expiry helpers (Bug 5 fix — single source of truth)
  // ---------------------------------------------------------------------------

  function getCoverImageExpiry(url) {
    try {
      const expires = parseInt(new URL(url).searchParams.get('x-expires'), 10);
      return isNaN(expires) ? null : new Date(expires * 1000);
    } catch {
      return null;
    }
  }

  function getLinkExpiry(url) {
    try {
      const { pathname } = new URL(url);
      const segments = pathname.split('/').filter(Boolean);
      // segments[0] = hash, segments[1] = hex expiry
      const hexSegment = segments[1];
      if (!hexSegment || !/^[0-9a-f]+$/i.test(hexSegment)) return null;
      const ts = parseInt(hexSegment, 16);
      // Sanity check: must look like a Unix timestamp in seconds (year > 2000)
      if (isNaN(ts) || ts < 946684800) return null;
      return new Date(ts * 1000);
    } catch {
      return null;
    }
  }

  function classifyExpiry(expiry, hadUrl) {
    if (!hadUrl) return { status: 'missing-url',   daysDifference: null, valid: false };
    if (!expiry) return { status: 'no-expiration', daysDifference: null, valid: false };

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfExp   = new Date(expiry.getFullYear(), expiry.getMonth(), expiry.getDate());
    const msPerDay     = 24 * 60 * 60 * 1000;
    const daysDifference = Math.round((startOfExp - startOfToday) / msPerDay);

    let status;
    if (daysDifference < 0) status = 'expired';
    else if (daysDifference === 0) status = 'to expire today';
    else status = 'not expired';

    return { status, daysDifference, valid: daysDifference >= 0 };
  }

  // ---------------------------------------------------------------------------
  // validateUrlExpiration — UNCHANGED
  // ---------------------------------------------------------------------------

  function validateUrlExpiration(url) {
    try {
      // Parse the URL
      const parsedUrl = new URL(url);

      // Get the x-expires parameter (Unix timestamp in seconds)
      const expiresParam = parsedUrl.searchParams.get('x-expires');

      if (!expiresParam) {
        return { status: 'no-expiration', daysDifference: null };
      }

      const expirationTimestamp = parseInt(expiresParam, 10);

      if (isNaN(expirationTimestamp)) {
        return { status: 'invalid-expiration', daysDifference: null };
      }

      // Convert expiration to milliseconds and create date objects
      const expirationDate = new Date(expirationTimestamp * 1000);
      const now = new Date();

      // Normalize both dates to midnight (start of day) for accurate day diff
      const startOfExpiration = new Date(
        expirationDate.getFullYear(),
        expirationDate.getMonth(),
        expirationDate.getDate()
      );
      const startOfToday = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate()
      );

      // Calculate difference in days
      const msPerDay = 24 * 60 * 60 * 1000;
      const daysDifference = Math.round(
        (startOfExpiration - startOfToday) / msPerDay
      );

      // Determine status
      let status;
      if (daysDifference < 0) {
        status = 'expired';
      } else if (daysDifference === 0) {
        status = 'to expire today';
      } else {
        status = 'not expired';
      }

      return {
        status,
        daysDifference,          // negative = expired, 0 = today, positive = days remaining
        expirationDate: expirationDate.toISOString(),
      };
    } catch (error) {
      return { status: 'invalid-url', daysDifference: null, error: error.message };
    }
  }

  // ---------------------------------------------------------------------------
  // countValidCoverImages — Bug 7 fix: delegates to countValidItems
  // ---------------------------------------------------------------------------

  /** @deprecated Use countValidItems() */
  function countValidCoverImages(items, key = 'CoverImage') {
    if (!Array.isArray(items)) {
      throw new TypeError('Input must be an array of objects');
    }
    const r = countValidItems(items, key);
    return {
      total: r.total,
      validCount: r.validCoverImageCount,
      expiredCount: r.results.filter((x) => x.coverImage.status === 'expired').length,
      expiringTodayCount: r.results.filter((x) => x.coverImage.status === 'to expire today').length,
      invalidCount: r.results.filter((x) =>
        ['invalid-url', 'no-expiration', 'invalid-expiration', 'missing-url']
          .includes(x.coverImage.status)
      ).length,
      results: r.results,
    };
  }

  // ---------------------------------------------------------------------------
  // getValidCoverImageItems — Bug 5 fix: uses shared helpers
  // ---------------------------------------------------------------------------

  function getValidCoverImageItems(items, key = 'CoverImage') {
    return items.filter((item) => {
      const url = item?.[key];
      if (!url || typeof url !== 'string') return false;
      return classifyExpiry(getCoverImageExpiry(url), true).valid;
    });
  }

  // ---------------------------------------------------------------------------
  // countValidItems — Bugs 1 & 4 fixed
  // ---------------------------------------------------------------------------

  function countValidItems(items, key = 'CoverImage') {
    if (!Array.isArray(items)) {
      throw new TypeError('Input must be an array of objects');
    }

    const results = items.map((item, index) => {
      // Bug 1 fix: `key` is honored so callers of countValidCoverImages(items, 'coverImage')
      // still resolve the correct field.
      const coverImage = item?.[key];
      const link = item?.Link;

      const coverResult = (coverImage && typeof coverImage === 'string')
        ? classifyExpiry(getCoverImageExpiry(coverImage), true)
        : { status: 'missing-url', daysDifference: null, valid: false };

      const linkResult = (link && typeof link === 'string')
        ? classifyExpiry(getLinkExpiry(link), true)
        : { status: 'missing-url', daysDifference: null, valid: false };

      // Bug 4 fix: an absent Link no longer disqualifies the item.
      const linkOk    = !link || linkResult.valid;
      const bothValid = coverResult.valid && linkOk;

      return {
        index,
        coverImage: { url: coverImage ?? null, ...coverResult },
        link:       { url: link ?? null, ...linkResult },
        bothValid,
      };
    });

    // Bug 1 fix: keep `validCount` as the primary legacy field, plus descriptive aliases.
    return {
      total: results.length,
      validCount:           results.filter((r) => r.coverImage.valid).length, // ← original name preserved
      validCoverImageCount: results.filter((r) => r.coverImage.valid).length,
      validLinkCount:       results.filter((r) => r.link.valid).length,
      fullyValidCount:      results.filter((r) => r.bothValid).length,
      results,
    };
  }

  // ---------------------------------------------------------------------------
  // transform & helpers — UNCHANGED (Bug 6 left as-is per your instruction)
  // ---------------------------------------------------------------------------

  function dateToKeyStamp(dateStr) {
    if (typeof dateStr !== 'string') return null;
    const digits = dateStr.replace(/\D/g, '');
    return /^\d{14}$/.test(digits) ? digits : null;
  }

  function buildFileKey(userId, dateStr) {
    if (typeof userId !== 'string' || !userId) return null;
    const stamp = dateToKeyStamp(dateStr);
    return stamp === null ? null : `${userId}_${stamp}`;
  }

  function transformPost(post, userId) {
    return {
      user_id:     userId,
      file_key:    buildFileKey(userId, post.Date),
      WhoCanView:  post.WhoCanView  ?? null,
      likes:       Number(post.Likes) || 0,
      date_posted: post.Date        ?? null,
      video_cdn:   post.Link        ?? null,
      image_cdn:   post.CoverImage  ?? null,
    };
  }

  function transform(input, options) {
    const opts   = options || {};
    const strict = !!opts.strict;

    const userId = getUserId(input);
    if (!userId) {
      throw new Error(
        'user_id not found — expected at path ' + JSON.stringify(USER_ID_PATH)
      );
    }

    const posts = sortByLikes(input);
    const validation = countValidItems(posts);
    const rows  = [];

    for (const post of posts) {
      const row = transformPost(post, userId);
      if (row.file_key === null) {
        if (strict) throw new Error('Invalid Date: ' + JSON.stringify(post.Date));
        continue;
      }
      rows.push(row);
    }

    return { rows, validation};
  }

  return { transform };
})();
window.tikJsonToB2 = tikJsonToB2;
