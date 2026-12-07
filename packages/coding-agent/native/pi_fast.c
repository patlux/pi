/*
 * Native multi-threaded session scanner for Pi coding-agent (optional Bun FFI accelerator).
 *
 * Zero external dependencies: standard POSIX + C99 + pthreads only.
 * On any unexpected or malformed JSONL line, marks the file/row for exact JS fallback so
 * results are guaranteed 100% bit-for-bit identical to the pure JavaScript implementation.
 */

#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#ifdef __APPLE__
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE
#endif
#endif

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <malloc/malloc.h>
#elif defined(__GLIBC__)
#include <malloc.h>
#endif

#define PI_FAST_ABI_VERSION 1u

/* ============================================================================
 * Growable byte buffer
 * ============================================================================ */

typedef struct {
	uint8_t *data;
	size_t len;
	size_t cap;
	bool oom;
} ByteBuf;

static void bb_init(ByteBuf *b, size_t initial_cap) {
	b->len = 0;
	b->cap = initial_cap;
	b->oom = false;
	if (initial_cap > 0) {
		b->data = (uint8_t *)malloc(initial_cap);
		if (!b->data) {
			b->cap = 0;
			b->oom = true;
		}
	} else {
		b->data = NULL;
	}
}

static void bb_free(ByteBuf *b) {
	free(b->data);
	b->data = NULL;
	b->len = 0;
	b->cap = 0;
}

static bool bb_reserve(ByteBuf *b, size_t extra) {
	if (b->oom) return false;
	if (extra > SIZE_MAX - b->len) {
		b->oom = true;
		return false;
	}
	size_t need = b->len + extra;
	if (need <= b->cap) return true;
	size_t next = b->cap ? b->cap : 256;
	while (next < need) {
		if (next > SIZE_MAX / 2) {
			next = need;
			break;
		}
		next *= 2;
	}
	uint8_t *p = (uint8_t *)realloc(b->data, next);
	if (!p) {
		b->oom = true;
		return false;
	}
	b->data = p;
	b->cap = next;
	return true;
}

static inline bool bb_push_byte(ByteBuf *b, uint8_t ch) {
	if (!bb_reserve(b, 1)) return false;
	b->data[b->len++] = ch;
	return true;
}

static inline bool bb_append(ByteBuf *b, const void *src, size_t n) {
	if (n == 0) return true;
	if (!bb_reserve(b, n)) return false;
	memcpy(b->data + b->len, src, n);
	b->len += n;
	return true;
}

/* ============================================================================
 * Low-level byte search & JSON helpers
 * ============================================================================ */

static inline bool matches_at(const uint8_t *buf, size_t pos, size_t end, const char *needle, size_t nlen) {
	return pos + nlen <= end && memcmp(buf + pos, needle, nlen) == 0;
}
#define MATCHES_LIT(buf, pos, end, lit) matches_at((buf), (pos), (end), (lit), sizeof(lit) - 1u)

static const uint8_t *find_bytes(const uint8_t *hay, size_t hlen, const char *needle, size_t nlen) {
	if (nlen == 0) return hay;
	if (nlen > hlen) return NULL;
	uint8_t first = (uint8_t)needle[0];
	const uint8_t *p = hay;
	const uint8_t *limit = hay + hlen - nlen + 1;
	while (p < limit) {
		const uint8_t *hit = (const uint8_t *)memchr(p, first, (size_t)(limit - p));
		if (!hit) return NULL;
		if (nlen == 1 || memcmp(hit + 1, needle + 1, nlen - 1) == 0) return hit;
		p = hit + 1;
	}
	return NULL;
}

static const uint8_t *rfind_bytes(const uint8_t *hay, size_t hlen, const char *needle, size_t nlen) {
	if (nlen == 0) return hay + hlen;
	if (nlen > hlen) return NULL;
	uint8_t first = (uint8_t)needle[0];
	for (size_t i = hlen - nlen + 1; i > 0; i--) {
		size_t idx = i - 1;
		if (hay[idx] == first && (nlen == 1 || memcmp(hay + idx + 1, needle + 1, nlen - 1) == 0)) {
			return hay + idx;
		}
	}
	return NULL;
}

static inline size_t skip_ws(const uint8_t *buf, size_t pos, size_t end) {
	while (pos < end) {
		uint8_t c = buf[pos];
		if (c == ' ' || c == '\t' || c == '\n' || c == '\r') pos++;
		else break;
	}
	return pos;
}

/* Skip a JSON string starting at opening quote `buf[start] == '"'`. Returns index of closing quote or -1. */
static inline int64_t skip_json_string(const uint8_t *buf, size_t start, size_t end) {
	size_t i = start + 1;
	while (i < end) {
		const uint8_t *q = (const uint8_t *)memchr(buf + i, '"', end - i);
		if (!q) return -1;
		size_t qpos = (size_t)(q - buf);
		size_t slashes = 0;
		size_t k = qpos;
		while (k > start + 1 && buf[k - 1] == '\\') {
			slashes++;
			k--;
		}
		if ((slashes & 1u) == 0u) return (int64_t)qpos;
		i = qpos + 1;
	}
	return -1;
}

static int64_t skip_json_container(const uint8_t *buf, size_t start, size_t end) {
	int depth = 0;
	size_t i = start;
	while (i < end) {
		uint8_t c = buf[i];
		if (c == '"') {
			int64_t close = skip_json_string(buf, i, end);
			if (close < 0) return -1;
			i = (size_t)close + 1;
			continue;
		}
		if (c == '{' || c == '[') {
			depth++;
		} else if (c == '}' || c == ']') {
			depth--;
			if (depth == 0) return (int64_t)(i + 1);
			if (depth < 0) return -1;
		}
		i++;
	}
	return -1;
}

static bool parse_nonneg_u64(const uint8_t *buf, size_t start, size_t end, uint64_t *out, size_t *next_pos) {
	if (start >= end) return false;
	uint8_t first = buf[start];
	if (first < '0' || first > '9') return false;
	if (first == '0') {
		if (start + 1 < end && buf[start + 1] >= '0' && buf[start + 1] <= '9') return false;
		*out = 0;
		*next_pos = start + 1;
		return true;
	}
	uint64_t val = 0;
	size_t i = start;
	while (i < end) {
		uint8_t d = buf[i];
		if (d < '0' || d > '9') break;
		if (val > 900719925474099ULL) return false; /* keep JS safe integer range */
		val = val * 10ULL + (uint64_t)(d - '0');
		i++;
	}
	if (i < end && (buf[i] == '.' || buf[i] == 'e' || buf[i] == 'E')) return false;
	*out = val;
	*next_pos = i;
	return true;
}

static inline int hex_val(uint8_t c) {
	if (c >= '0' && c <= '9') return (int)(c - '0');
	if (c >= 'a' && c <= 'f') return (int)(c - 'a' + 10);
	if (c >= 'A' && c <= 'F') return (int)(c - 'A' + 10);
	return -1;
}

static bool append_utf8_cp(ByteBuf *out, uint32_t cp) {
	uint8_t tmp[4];
	if (cp <= 0x7Fu) {
		tmp[0] = (uint8_t)cp;
		return bb_append(out, tmp, 1);
	}
	if (cp <= 0x7FFu) {
		tmp[0] = (uint8_t)(0xC0u | (cp >> 6));
		tmp[1] = (uint8_t)(0x80u | (cp & 0x3Fu));
		return bb_append(out, tmp, 2);
	}
	if (cp <= 0xFFFFu) {
		tmp[0] = (uint8_t)(0xE0u | (cp >> 12));
		tmp[1] = (uint8_t)(0x80u | ((cp >> 6) & 0x3Fu));
		tmp[2] = (uint8_t)(0x80u | (cp & 0x3Fu));
		return bb_append(out, tmp, 3);
	}
	if (cp <= 0x10FFFFu) {
		tmp[0] = (uint8_t)(0xF0u | (cp >> 18));
		tmp[1] = (uint8_t)(0x80u | ((cp >> 12) & 0x3Fu));
		tmp[2] = (uint8_t)(0x80u | ((cp >> 6) & 0x3Fu));
		tmp[3] = (uint8_t)(0x80u | (cp & 0x3Fu));
		return bb_append(out, tmp, 4);
	}
	return false;
}

/*
 * Decode JSON string body `buf[body_start..body_end)` (quotes excluded) into `out`.
 * Returns false on invalid escape, raw control char (< 0x20), or lone UTF-16 surrogate
 * (so caller falls back to JS JSON.parse for exact WTF-8/JS string semantics).
 */
static bool decode_json_string_into(const uint8_t *buf, size_t body_start, size_t body_end, ByteBuf *out) {
	/* Reject raw control chars in unescaped spans and copy chunks between backslashes. */
	size_t i = body_start;
	const uint8_t *bs = (const uint8_t *)memchr(buf + i, '\\', body_end - i);
	if (!bs) {
		for (size_t k = i; k < body_end; k++) {
			if (buf[k] < 0x20u) return false;
		}
		return bb_append(out, buf + i, body_end - i);
	}

	while (i < body_end) {
		size_t seg_end = bs ? (size_t)(bs - buf) : body_end;
		for (size_t k = i; k < seg_end; k++) {
			if (buf[k] < 0x20u) return false;
		}
		if (seg_end > i) {
			if (!bb_append(out, buf + i, seg_end - i)) return false;
		}
		if (!bs) break;
		size_t esc = seg_end + 1;
		if (esc >= body_end) return false;
		uint8_t e = buf[esc];
		switch (e) {
			case '"': if (!bb_push_byte(out, '"')) return false; i = esc + 1; break;
			case '\\': if (!bb_push_byte(out, '\\')) return false; i = esc + 1; break;
			case '/': if (!bb_push_byte(out, '/')) return false; i = esc + 1; break;
			case 'b': if (!bb_push_byte(out, '\b')) return false; i = esc + 1; break;
			case 'f': if (!bb_push_byte(out, '\f')) return false; i = esc + 1; break;
			case 'n': if (!bb_push_byte(out, '\n')) return false; i = esc + 1; break;
			case 'r': if (!bb_push_byte(out, '\r')) return false; i = esc + 1; break;
			case 't': if (!bb_push_byte(out, '\t')) return false; i = esc + 1; break;
			case 'u': {
				if (esc + 4 >= body_end) return false;
				int h0 = hex_val(buf[esc + 1]);
				int h1 = hex_val(buf[esc + 2]);
				int h2 = hex_val(buf[esc + 3]);
				int h3 = hex_val(buf[esc + 4]);
				if ((h0 | h1 | h2 | h3) < 0) return false;
				uint32_t u = (uint32_t)((h0 << 12) | (h1 << 8) | (h2 << 4) | h3);
				i = esc + 5;
				if (u >= 0xD800u && u <= 0xDBFFu) {
					/* High surrogate: require matching low surrogate for exact UTF-8. */
					if (i + 5 < body_end && buf[i] == '\\' && buf[i + 1] == 'u') {
						int l0 = hex_val(buf[i + 2]);
						int l1 = hex_val(buf[i + 3]);
						int l2 = hex_val(buf[i + 4]);
						int l3 = hex_val(buf[i + 5]);
						if ((l0 | l1 | l2 | l3) < 0) return false;
						uint32_t low = (uint32_t)((l0 << 12) | (l1 << 8) | (l2 << 4) | l3);
						if (low >= 0xDC00u && low <= 0xDFFFu) {
							uint32_t cp = 0x10000u + (((u - 0xD800u) << 10) | (low - 0xDC00u));
							if (!append_utf8_cp(out, cp)) return false;
							i += 6;
							break;
						}
					}
					return false;
				}
				if (u >= 0xDC00u && u <= 0xDFFFu) return false;
				if (!append_utf8_cp(out, u)) return false;
				break;
			}
			default:
				return false;
		}
		bs = (i < body_end) ? (const uint8_t *)memchr(buf + i, '\\', body_end - i) : NULL;
	}
	return true;
}

/* ============================================================================
 * Part 1: Batch /resume SessionInfo scanner (pi_scan_session_infos_batch)
 * ============================================================================ */

static bool is_skippable_info_line(const uint8_t *buf, size_t start, size_t end) {
	if (end - start < 16 || buf[start] != '{') return false;
	switch (buf[start + 9]) {
		case 'm': return matches_at(buf, start, end, "{\"type\":\"model_change\",", 23);
		case 's': return matches_at(buf, start, end, "{\"type\":\"session\",", 18);
		case 'c':
			return matches_at(buf, start, end, "{\"type\":\"custom\",", 17) ||
			       matches_at(buf, start, end, "{\"type\":\"custom_message\",", 25) ||
			       matches_at(buf, start, end, "{\"type\":\"compaction\",", 21) ||
			       matches_at(buf, start, end, "{\"type\":\"context_edit\",", 23);
		case 'b': return matches_at(buf, start, end, "{\"type\":\"branch_summary\",", 25);
		case 'l': return matches_at(buf, start, end, "{\"type\":\"label\",", 16);
		case 't': return matches_at(buf, start, end, "{\"type\":\"thinking_level_change\",", 32);
		case 'u': return matches_at(buf, start, end, "{\"type\":\"usage\",", 16);
		default: return false;
	}
}

static bool extract_content_blocks_text(const uint8_t *buf, size_t start, size_t end, ByteBuf *msg_text) {
	msg_text->len = 0;
	if (start >= end) return true;

	bool has_any_block = false;
	size_t i = start;
	while (i < end) {
		i = skip_ws(buf, i, end);
		if (i >= end) break;
		if (buf[i] != '{') return false;
		i++;
		bool is_type_text = false;
		int64_t text_body_start = -1;
		int64_t text_body_end = -1;
		while (i < end) {
			i = skip_ws(buf, i, end);
			if (i >= end) return false;
			if (buf[i] == '}') {
				i++;
				break;
			}
			if (buf[i] != '"') return false;
			int64_t key_end = skip_json_string(buf, i, end);
			if (key_end < 0) return false;
			size_t key_len = (size_t)key_end - i - 1;
			if (key_len >= 9 && key_len <= 24) {
				if (memchr(buf + i + 1, '\\', key_len) != NULL) return false;
			}
			bool is_type_key = (key_len == 4 && memcmp(buf + i + 1, "type", 4) == 0);
			bool is_text_key = (key_len == 4 && memcmp(buf + i + 1, "text", 4) == 0);
			i = skip_ws(buf, (size_t)key_end + 1, end);
			if (i >= end || buf[i] != ':') return false;
			i = skip_ws(buf, i + 1, end);
			if (i >= end) return false;
			uint8_t vb = buf[i];
			if (vb == '"') {
				int64_t val_end = skip_json_string(buf, i, end);
				if (val_end < 0) return false;
				if (is_type_key) {
					size_t vlen = (size_t)val_end - i - 1;
					if (vlen >= 9 && vlen <= 24 && memchr(buf + i + 1, '\\', vlen) != NULL) return false;
					is_type_text = (vlen == 4 && memcmp(buf + i + 1, "text", 4) == 0);
				} else if (is_text_key) {
					text_body_start = (int64_t)(i + 1);
					text_body_end = val_end;
				}
				i = (size_t)val_end + 1;
			} else if (vb == '{' || vb == '[') {
				if (is_type_key) is_type_text = false;
				if (is_text_key) { text_body_start = -1; text_body_end = -1; }
				int64_t next = skip_json_container(buf, i, end);
				if (next < 0) return false;
				i = (size_t)next;
			} else {
				if (is_type_key) is_type_text = false;
				if (is_text_key) { text_body_start = -1; text_body_end = -1; }
				while (i < end && buf[i] != ',' && buf[i] != '}' &&
				       buf[i] != ' ' && buf[i] != '\t' && buf[i] != '\n' && buf[i] != '\r') {
					i++;
				}
			}
			i = skip_ws(buf, i, end);
			if (i < end && buf[i] == ',') {
				i++;
			} else if (i >= end || buf[i] != '}') {
				return false;
			}
		}
		if (is_type_text) {
			if (text_body_start < 0) return false;
			if (has_any_block) {
				if (!bb_push_byte(msg_text, ' ')) return false;
			}
			if (!decode_json_string_into(buf, (size_t)text_body_start, (size_t)text_body_end, msg_text)) {
				return false;
			}
			has_any_block = true;
		}
		i = skip_ws(buf, i, end);
		if (i < end) {
			if (buf[i] == ',') i++;
			else return false;
		}
	}
	return true;
}

static bool extract_tail_timestamp(const uint8_t *buf, size_t start, size_t tail_end, uint64_t *out_ts) {
	size_t i = start;
	bool found = false;
	uint64_t ts = 0;
	while (i < tail_end) {
		i = skip_ws(buf, i, tail_end);
		if (i >= tail_end) break;
		if (buf[i] != '"') return false;
		int64_t key_end = skip_json_string(buf, i, tail_end);
		if (key_end < 0) return false;
		size_t key_len = (size_t)key_end - i - 1;
		bool is_ts_key = (key_len == 9 && memcmp(buf + i + 1, "timestamp", 9) == 0);
		i = skip_ws(buf, (size_t)key_end + 1, tail_end);
		if (i >= tail_end || buf[i] != ':') return false;
		i = skip_ws(buf, i + 1, tail_end);
		if (i >= tail_end) return false;
		uint8_t vb = buf[i];
		if (vb == '"') {
			int64_t val_end = skip_json_string(buf, i, tail_end);
			if (val_end < 0) return false;
			if (is_ts_key) found = false;
			i = (size_t)val_end + 1;
		} else if (vb == '{' || vb == '[') {
			if (is_ts_key) found = false;
			int64_t next = skip_json_container(buf, i, tail_end);
			if (next < 0) return false;
			i = (size_t)next;
		} else if (is_ts_key) {
			size_t next = 0;
			if (!parse_nonneg_u64(buf, i, tail_end, &ts, &next)) return false;
			found = true;
			i = next;
		} else {
			while (i < tail_end && buf[i] != ',' && buf[i] != '}' &&
			       buf[i] != ' ' && buf[i] != '\t' && buf[i] != '\n' && buf[i] != '\r') {
				i++;
			}
		}
		i = skip_ws(buf, i, tail_end);
		if (i < tail_end) {
			if (buf[i] == ',') i++;
			else return false;
		}
	}
	if (!found) return false;
	*out_ts = ts;
	return true;
}

typedef struct {
	uint8_t status;           /* 0 = invalid/error, 1 = ok, 2 = needs_js_fallback */
	uint8_t has_activity;     /* 1 if last_activity_ms is set */
	uint16_t reserved;
	uint32_t message_count;
	double last_activity_ms;
	double mtime_ms;
	ByteBuf header;
	ByteBuf first_msg;
	ByteBuf all_msgs;
	ByteBuf session_info_lines; /* packed [u32 len][bytes]... for session_info lines */
	uint32_t session_info_count;
} FileScanResult;

static void fsr_free(FileScanResult *r) {
	bb_free(&r->header);
	bb_free(&r->first_msg);
	bb_free(&r->all_msgs);
	bb_free(&r->session_info_lines);
}

static void *anon_alloc(size_t size) {
	if (size == 0) return NULL;
	void *p = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
	return p == MAP_FAILED ? NULL : p;
}

static void anon_free(void *ptr, size_t size) {
	if (ptr && size > 0) {
		munmap(ptr, size);
	}
}

static void scan_one_session_file(const char *path, FileScanResult *res, ByteBuf *scratch_msg, uint8_t *read_buf, size_t read_cap) {
	memset(res, 0, sizeof(*res));
	int fd = open(path, O_RDONLY);
	if (fd < 0) {
		res->status = 0;
		return;
	}
	struct stat st;
	if (fstat(fd, &st) != 0 || st.st_size <= 0) {
		close(fd);
		res->status = 0;
		return;
	}
#ifdef __APPLE__
	res->mtime_ms = (double)st.st_mtimespec.tv_sec * 1000.0 + (double)st.st_mtimespec.tv_nsec / 1000000.0;
#else
	res->mtime_ms = (double)st.st_mtim.tv_sec * 1000.0 + (double)st.st_mtim.tv_nsec / 1000000.0;
#endif

	size_t fsize = (size_t)st.st_size;
	const uint8_t *base = NULL;
	bool mapped = false;
	/*
	 * Use thread-local read buffer for files up to `read_cap` (1 MiB) to avoid XNU vm_map
	 * lock contention from small mmap/munmap while keeping worker peak RAM tightly bounded.
	 * Larger files use read-only mmap with MADV_SEQUENTIAL + MADV_DONTNEED on release.
	 */
	if (fsize <= read_cap) {
		size_t got = 0;
		while (got < fsize) {
			ssize_t n = read(fd, read_buf + got, fsize - got);
			if (n <= 0) break;
			got += (size_t)n;
		}
		close(fd);
		if (got != fsize) {
			res->status = 2;
			return;
		}
		base = read_buf;
	} else {
		void *m = mmap(NULL, fsize, PROT_READ, MAP_PRIVATE, fd, 0);
		close(fd);
		if (m == MAP_FAILED) {
			res->status = 2;
			return;
		}
		madvise(m, fsize, MADV_SEQUENTIAL);
		base = (const uint8_t *)m;
		mapped = true;
	}

	bb_init(&res->header, 0);
	bb_init(&res->first_msg, 0);
	bb_init(&res->all_msgs, 0);
	bb_init(&res->session_info_lines, 0);

	bool have_header = false;
	size_t pos = 0;
	while (pos < fsize) {
		const uint8_t *nl = (const uint8_t *)memchr(base + pos, '\n', fsize - pos);
		size_t line_end = nl ? (size_t)(nl - base) : fsize;
		size_t next_pos = nl ? line_end + 1 : fsize;
		size_t trimmed = (line_end > pos && base[line_end - 1] == '\r') ? line_end - 1 : line_end;

		/* Skip empty/whitespace-only lines just like parseSessionEntryLine */
		size_t line_start = pos;
		while (line_start < trimmed && (base[line_start] == ' ' || base[line_start] == '\t')) line_start++;
		if (line_start == trimmed) {
			pos = next_pos;
			continue;
		}

		if (!have_header) {
			if (!matches_at(base, line_start, trimmed, "{\"type\":\"session\",", 18)) {
				/* Could be malformed JSON line before valid header or non-session first entry -> JS fallback */
				res->status = 2;
				goto done;
			}
			if (!bb_append(&res->header, base + line_start, trimmed - line_start)) {
				res->status = 2;
				goto done;
			}
			have_header = true;
			pos = next_pos;
			continue;
		}

		/* Fast-skip non-conversation entries */
		if (is_skippable_info_line(base, line_start, trimmed)) {
			pos = next_pos;
			continue;
		}

		/* session_info lines (rare, tiny): record raw line for exact JS name parsing */
		if (matches_at(base, line_start, trimmed, "{\"type\":\"session_info\",", 23)) {
			uint32_t llen = (uint32_t)(trimmed - line_start);
			if (!bb_append(&res->session_info_lines, &llen, 4) ||
			    !bb_append(&res->session_info_lines, base + line_start, llen)) {
				res->status = 2;
				goto done;
			}
			res->session_info_count++;
			pos = next_pos;
			continue;
		}

		/* Message entries */
		if (trimmed - line_start >= 48 &&
		    base[trimmed - 1] == '}' &&
		    base[trimmed - 2] == '}' &&
		    matches_at(base, line_start, trimmed, "{\"type\":\"message\",\"id\":\"", 24)) {
			size_t search_start = line_start + 24;
			size_t search_end = (line_start + 320 < trimmed) ? (line_start + 320) : trimmed;
			const uint8_t *role_hit = find_bytes(base + search_start, search_end - search_start, ",\"message\":{\"role\":\"", 20);
			if (role_hit) {
				size_t role_pos = (size_t)(role_hit - base) + 20;
				uint8_t rc = role_pos < trimmed ? base[role_pos] : 0;

				if (rc == 't' && matches_at(base, role_pos, trimmed, "toolResult\",\"toolCallId\":\"", 26)) {
					size_t tail_end = trimmed - 2;
					size_t fast_start = (tail_end > line_start + 160) ? (tail_end - 160) : line_start;
					bool ok = rfind_bytes(base + fast_start, tail_end - fast_start, ",\"isError\":", 11) != NULL;
					if (!ok && fast_start > line_start) {
						size_t extra_end = fast_start + 11;
						if (extra_end > tail_end) extra_end = tail_end;
						ok = rfind_bytes(base + line_start, extra_end - line_start, ",\"isError\":", 11) != NULL;
					}
					if (ok) {
						res->message_count++;
						pos = next_pos;
						continue;
					}
				} else if (rc == 's' && matches_at(base, role_pos, trimmed, "system\",", 8)) {
					res->message_count++;
					pos = next_pos;
					continue;
				} else if (rc == 'b' && matches_at(base, role_pos, trimmed, "bashExecution\",", 15)) {
					res->message_count++;
					pos = next_pos;
					continue;
				} else if (rc == 'a' && matches_at(base, role_pos, trimmed, "assistant\",\"content\":[", 22)) {
					size_t content_start = role_pos + 22;
					size_t api_limit = trimmed - 1;
					size_t api_fast_start = (api_limit > content_start + 1536) ? (api_limit - 1536) : content_start;
					const uint8_t *api_hit = rfind_bytes(base + api_fast_start, api_limit - api_fast_start, "],\"api\":\"", 9);
					if (!api_hit && api_fast_start > content_start) {
						size_t extra_end = api_fast_start + 9;
						if (extra_end > api_limit) extra_end = api_limit;
						api_hit = rfind_bytes(base + content_start, extra_end - content_start, "],\"api\":\"", 9);
					}
					if (api_hit && (size_t)(api_hit - base) >= content_start) {
						size_t api_idx = (size_t)(api_hit - base);
						uint64_t ts = 0;
						if (extract_tail_timestamp(base, api_idx + 2, trimmed - 2, &ts) &&
						    extract_content_blocks_text(base, content_start, api_idx, scratch_msg)) {
							res->message_count++;
							double ts_d = (double)ts;
							if (!res->has_activity || ts_d > res->last_activity_ms) {
								res->last_activity_ms = ts_d;
								res->has_activity = 1;
							}
							if (scratch_msg->len > 0) {
								if (res->all_msgs.len > 0 && !bb_push_byte(&res->all_msgs, ' ')) {
									res->status = 2;
									goto done;
								}
								if (!bb_append(&res->all_msgs, scratch_msg->data, scratch_msg->len)) {
									res->status = 2;
									goto done;
								}
							}
							pos = next_pos;
							continue;
						}
					}
				} else if (rc == 'u' && matches_at(base, role_pos, trimmed, "user\",\"content\":", 16)) {
					size_t val_pos = role_pos + 16;
					if (val_pos < trimmed - 2) {
						scratch_msg->len = 0;
						size_t after_content = 0;
						bool parsed_ok = false;
						if (base[val_pos] == '"') {
							int64_t close = skip_json_string(base, val_pos, trimmed - 2);
							if (close >= 0 && decode_json_string_into(base, val_pos + 1, (size_t)close, scratch_msg)) {
								after_content = (size_t)close + 1;
								parsed_ok = true;
							}
						} else if (base[val_pos] == '[') {
							int64_t arr_end = skip_json_container(base, val_pos, trimmed - 2);
							if (arr_end >= 2 && extract_content_blocks_text(base, val_pos + 1, (size_t)arr_end - 1, scratch_msg)) {
								after_content = (size_t)arr_end;
								parsed_ok = true;
							}
						}
						if (parsed_ok && after_content < trimmed - 2 && base[after_content] == ',') {
							uint64_t ts = 0;
							if (extract_tail_timestamp(base, after_content + 1, trimmed - 2, &ts)) {
								res->message_count++;
								double ts_d = (double)ts;
								if (!res->has_activity || ts_d > res->last_activity_ms) {
									res->last_activity_ms = ts_d;
									res->has_activity = 1;
								}
								if (scratch_msg->len > 0) {
									if (res->first_msg.len == 0) {
										if (!bb_append(&res->first_msg, scratch_msg->data, scratch_msg->len)) {
											res->status = 2;
											goto done;
										}
									}
									if (res->all_msgs.len > 0 && !bb_push_byte(&res->all_msgs, ' ')) {
										res->status = 2;
										goto done;
									}
									if (!bb_append(&res->all_msgs, scratch_msg->data, scratch_msg->len)) {
										res->status = 2;
										goto done;
									}
								}
								pos = next_pos;
								continue;
							}
						}
					}
				}
			}
		}

		/* Any unrecognized or malformed line -> exact JS buildSessionInfo fallback for this file */
		res->status = 2;
		goto done;
	}

	res->status = have_header ? 1 : 0;

done:
	if (mapped) {
		munmap((void *)base, fsize);
	}
	if (res->status != 1) {
		fsr_free(res);
	}
}

typedef struct {
	const char **paths;
	uint32_t count;
	uint32_t next_idx;
	FileScanResult *results;
} BatchWork;

static void *batch_worker(void *arg) {
	BatchWork *w = (BatchWork *)arg;
	ByteBuf scratch;
	bb_init(&scratch, 4096);
	const size_t read_cap = 1024u * 1024u;
	uint8_t *read_buf = (uint8_t *)anon_alloc(read_cap);
	if (!read_buf) {
		bb_free(&scratch);
		return NULL;
	}
	for (;;) {
		uint32_t idx = __atomic_fetch_add(&w->next_idx, 1u, __ATOMIC_RELAXED);
		if (idx >= w->count) break;
		scan_one_session_file(w->paths[idx], &w->results[idx], &scratch, read_buf, read_cap);
	}
	anon_free(read_buf, read_cap);
	bb_free(&scratch);
	return NULL;
}

/* Packed binary record per file (56 bytes, naturally aligned):
 *   u8  status (0=invalid, 1=ok, 2=js_fallback)
 *   u8  has_activity
 *   u16 reserved
 *   u32 message_count
 *   f64 last_activity_ms
 *   f64 mtime_ms
 *   u32 header_off, header_len
 *   u32 first_off, first_len
 *   u32 all_off, all_len
 *   u32 sinfo_off, sinfo_len (sinfo_count stored in reserved if needed -> let's use explicit u32)
 */
typedef struct {
	uint8_t status;
	uint8_t has_activity;
	uint16_t reserved;
	uint32_t message_count;
	double last_activity_ms;
	double mtime_ms;
	uint32_t header_off;
	uint32_t header_len;
	uint32_t first_off;
	uint32_t first_len;
	uint32_t all_off;
	uint32_t all_len;
	uint32_t sinfo_off;
	uint32_t sinfo_len;
	uint32_t sinfo_count;
	uint32_t pad;
} PackedFileRecord;

uint32_t pi_fast_abi_version(void) {
	return PI_FAST_ABI_VERSION;
}

void pi_fast_free(void *ptr, uint64_t len) {
	if (ptr && len > 0) {
		munmap(ptr, (size_t)len);
	}
#ifdef __APPLE__
	malloc_zone_pressure_relief(NULL, 0);
#elif defined(__GLIBC__)
	malloc_trim(0);
#endif
}

/*
 * Scan `file_count` NUL-delimited file paths in `paths_buf` using `nthreads` worker threads.
 * Returns a newly malloc'd buffer containing:
 *   [u32 magic = 0x50494631][u32 file_count][u64 payload_offset]
 *   [PackedFileRecord[file_count]]
 *   [UTF-8 payload bytes...]
 * Writes total byte length into `*out_len`. Caller MUST free with `pi_fast_free`.
 */
uint8_t *pi_scan_session_infos_batch(
	const uint8_t *paths_buf,
	uint32_t paths_len,
	uint32_t file_count,
	uint32_t nthreads,
	uint64_t *out_len
) {
	*out_len = 0;
	if (!paths_buf || file_count == 0) return NULL;

	const char **paths = (const char **)malloc((size_t)file_count * sizeof(char *));
	FileScanResult *results = (FileScanResult *)calloc((size_t)file_count, sizeof(FileScanResult));
	if (!paths || !results) {
		free(paths);
		free(results);
		return NULL;
	}

	uint32_t parsed = 0;
	uint32_t cursor = 0;
	while (parsed < file_count && cursor < paths_len) {
		paths[parsed++] = (const char *)(paths_buf + cursor);
		const uint8_t *nul = (const uint8_t *)memchr(paths_buf + cursor, 0, paths_len - cursor);
		if (!nul) break;
		cursor = (uint32_t)(nul - paths_buf) + 1u;
	}
	if (parsed != file_count) {
		free(paths);
		free(results);
		return NULL;
	}

	if (nthreads < 1u) nthreads = 1u;
	if (nthreads > 16u) nthreads = 16u;
	if (nthreads > file_count) nthreads = file_count;

	BatchWork work = { paths, file_count, 0u, results };
	if (nthreads == 1u) {
		batch_worker(&work);
	} else {
		pthread_t th[16];
		uint32_t spawned = 0;
		for (uint32_t t = 0; t < nthreads; t++) {
			if (pthread_create(&th[t], NULL, batch_worker, &work) == 0) {
				spawned++;
			} else {
				break;
			}
		}
		if (spawned == 0) {
			batch_worker(&work);
		} else {
			for (uint32_t t = 0; t < spawned; t++) {
				pthread_join(th[t], NULL);
			}
		}
	}

	/* Compute total payload size (must fit u32 offsets; mark huge overflow files as JS fallback). */
	uint64_t payload_size = 0;
	for (uint32_t i = 0; i < file_count; i++) {
		FileScanResult *r = &results[i];
		if (r->status != 1) continue;
		uint64_t add = (uint64_t)r->header.len + (uint64_t)r->first_msg.len +
		               (uint64_t)r->all_msgs.len + (uint64_t)r->session_info_lines.len;
		if (payload_size + add > 0xE0000000ULL) {
			fsr_free(r);
			r->status = 2;
			continue;
		}
		payload_size += add;
	}

	uint64_t header_bytes = 16ULL;
	uint64_t records_bytes = (uint64_t)file_count * (uint64_t)sizeof(PackedFileRecord);
	uint64_t payload_offset = header_bytes + records_bytes;
	uint64_t total_bytes = payload_offset + payload_size;

	uint8_t *out = (uint8_t *)anon_alloc((size_t)total_bytes);
	if (!out) {
		for (uint32_t i = 0; i < file_count; i++) fsr_free(&results[i]);
		free(paths);
		free(results);
		return NULL;
	}

	uint32_t magic = 0x50494631u; /* "PIF1" */
	memcpy(out + 0, &magic, 4);
	memcpy(out + 4, &file_count, 4);
	memcpy(out + 8, &payload_offset, 8);

	PackedFileRecord *recs = (PackedFileRecord *)(out + header_bytes);
	uint8_t *payload = out + payload_offset;
	uint32_t poff = 0;

	for (uint32_t i = 0; i < file_count; i++) {
		FileScanResult *r = &results[i];
		PackedFileRecord rec;
		memset(&rec, 0, sizeof(rec));
		rec.status = r->status;
		rec.has_activity = r->has_activity;
		rec.message_count = r->message_count;
		rec.last_activity_ms = r->last_activity_ms;
		rec.mtime_ms = r->mtime_ms;
		if (r->status == 1) {
			rec.header_off = poff;
			rec.header_len = (uint32_t)r->header.len;
			if (r->header.len > 0) { memcpy(payload + poff, r->header.data, r->header.len); poff += rec.header_len; }

			rec.first_off = poff;
			rec.first_len = (uint32_t)r->first_msg.len;
			if (r->first_msg.len > 0) { memcpy(payload + poff, r->first_msg.data, r->first_msg.len); poff += rec.first_len; }

			rec.all_off = poff;
			rec.all_len = (uint32_t)r->all_msgs.len;
			if (r->all_msgs.len > 0) { memcpy(payload + poff, r->all_msgs.data, r->all_msgs.len); poff += rec.all_len; }

			rec.sinfo_off = poff;
			rec.sinfo_len = (uint32_t)r->session_info_lines.len;
			rec.sinfo_count = r->session_info_count;
			if (r->session_info_lines.len > 0) {
				memcpy(payload + poff, r->session_info_lines.data, r->session_info_lines.len);
				poff += rec.sinfo_len;
			}
		}
		recs[i] = rec;
		fsr_free(r);
	}

	free(paths);
	free(results);
	*out_len = total_bytes;
	return out;
}

/* ============================================================================
 * Part 2: Parallel mmap Giant Session File Scanner (pi_scan_session_file)
 * ============================================================================ */

#define PIS2_MAGIC 0x50495332u
#define POOL_NONE  0xFFFFu

#define ROW_KIND_FALLBACK    0u
#define ROW_KIND_CUSTOM      1u
#define ROW_KIND_CUSTOM_MSG  2u
#define ROW_KIND_TOOL_RESULT 3u
#define ROW_KIND_ASSISTANT   4u
#define ROW_KIND_COMPACTION  5u

#define ROW_FLAG_HAS_TEXT_KNOWN  (1u << 0)
#define ROW_FLAG_HAS_TEXT        (1u << 1)
#define ROW_FLAG_BOOL_VAL        (1u << 2)
#define ROW_FLAG_HAS_DETAILS     (1u << 3)
#define ROW_FLAG_HAS_PARENT      (1u << 4)
#define ROW_FLAG_HAS_DURATION    (1u << 5)
#define ROW_FLAG_ASST_EXTRA_TAIL (1u << 6)
#define ROW_FLAG_PARENT_IS_PREV  (1u << 7)

typedef struct {
	uint64_t offset;
	uint32_t length;
	uint8_t kind;
	uint8_t flags;
	uint16_t id_len;
	uint32_t id_off;
	uint32_t parent_off;
	uint16_t parent_len;
	uint16_t aux_len; /* tcid_len for TOOL_RESULT, firstKept_len for COMPACTION */
	uint32_t aux_off; /* tcid_off (in tcid_blob) for TOOL_RESULT, firstKept_off (in strings) for COMPACTION */
	uint32_t ts_str_off;
	uint16_t ts_str_len;
	uint16_t pool_id; /* interned customType (CUSTOM/CUSTOM_MSG) or toolName (TOOL_RESULT) */
	double ts_ms;
	double msg_ts;
	double duration_ms;
} PackedSessionRow; /* 64 bytes */

typedef struct {
	uint32_t row_idx;
	uint16_t api_id;
	uint16_t prov_id;
	uint16_t model_id;
	uint16_t stop_id;
	uint32_t usage_flags; /* bit 0: costUnavailable, bit 1: hasReasoning, bit 2: totalFromProvider */
	double usage[10]; /* input, output, cacheRead, cacheWrite, totalTokens, cost.{in,out,cr,cw,total} */
	double reasoning;
} PackedAssistantData; /* 104 bytes */

static inline bool is_digit2(const uint8_t *p) {
	return p[0] >= '0' && p[0] <= '9' && p[1] >= '0' && p[1] <= '9';
}

/*
 * Parse canonical JS `Date.prototype.toISOString()` timestamp `YYYY-MM-DDTHH:MM:SS.sssZ`
 * (24 ASCII bytes) directly into exact epoch ms (UTC). Returns NAN if non-canonical so
 * caller preserves the raw string verbatim.
 */
static double parse_canonical_iso_ms(const uint8_t *p, size_t len) {
	if (len != 24) return (double)NAN;
	if (p[4] != '-' || p[7] != '-' || p[10] != 'T' || p[13] != ':' || p[16] != ':' || p[19] != '.' || p[23] != 'Z') {
		return (double)NAN;
	}
	if (!is_digit2(p) || !is_digit2(p + 2) || !is_digit2(p + 5) || !is_digit2(p + 8) ||
	    !is_digit2(p + 11) || !is_digit2(p + 14) || !is_digit2(p + 17) ||
	    !is_digit2(p + 20) || p[22] < '0' || p[22] > '9') {
		return (double)NAN;
	}
	int year = (p[0] - '0') * 1000 + (p[1] - '0') * 100 + (p[2] - '0') * 10 + (p[3] - '0');
	int month = (p[5] - '0') * 10 + (p[6] - '0');
	int day = (p[8] - '0') * 10 + (p[9] - '0');
	int hour = (p[11] - '0') * 10 + (p[12] - '0');
	int min = (p[14] - '0') * 10 + (p[15] - '0');
	int sec = (p[17] - '0') * 10 + (p[18] - '0');
	int ms = (p[20] - '0') * 100 + (p[21] - '0') * 10 + (p[22] - '0');
	if (year < 1970 || year > 9999 || month < 1 || month > 12 || hour > 23 || min > 59 || sec > 59) {
		return (double)NAN;
	}
	static const int mdays[12] = { 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 };
	bool leap = (year % 4 == 0 && (year % 100 != 0 || year % 400 == 0));
	int max_day = mdays[month - 1] + ((month == 2 && leap) ? 1 : 0);
	if (day < 1 || day > max_day) return (double)NAN;

	/* Howard Hinnant civil-from-days algorithm (exact days since 1970-01-01). */
	int64_t y = (int64_t)year - (month <= 2 ? 1 : 0);
	int64_t era = y / 400;
	int64_t yoe = y - era * 400;
	int64_t m_adj = (int64_t)month + (month > 2 ? -3 : 9);
	int64_t doy = (153 * m_adj + 2) / 5 + (int64_t)day - 1;
	int64_t doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
	int64_t days = era * 146097 + doe - 719468;
	int64_t total_ms = (((days * 24 + hour) * 60 + min) * 60 + sec) * 1000 + ms;
	return (double)total_ms;
}

/* Parse a simple JSON string without escapes at `buf[quote_pos] == '"'`. Returns close quote idx or -1. */
static inline int64_t parse_plain_json_str(const uint8_t *buf, size_t quote_pos, size_t end) {
	if (quote_pos >= end || buf[quote_pos] != '"') return -1;
	size_t i = quote_pos + 1;
	const uint8_t *q = (const uint8_t *)memchr(buf + i, '"', end - i);
	if (!q) return -1;
	size_t qpos = (size_t)(q - buf);
	if (memchr(buf + i, '\\', qpos - i) != NULL) return -1;
	for (size_t k = i; k < qpos; k++) {
		if (buf[k] < 0x20u) return -1;
	}
	return (int64_t)qpos;
}

static bool parse_json_double(const uint8_t *buf, size_t start, size_t end, double *out, size_t *next_pos) {
	if (start >= end) return false;
	char tmp[64];
	size_t i = start;
	size_t n = 0;
	while (i < end && n < sizeof(tmp) - 1) {
		uint8_t c = buf[i];
		if ((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.' || c == 'e' || c == 'E') {
			tmp[n++] = (char)c;
			i++;
		} else {
			break;
		}
	}
	if (n == 0) return false;
	tmp[n] = '\0';
	char *endptr = NULL;
	double v = strtod(tmp, &endptr);
	if (endptr != tmp + n || !isfinite(v)) return false;
	*out = v;
	*next_pos = i;
	return true;
}

static bool parse_bool_at(const uint8_t *buf, size_t start, size_t end, bool *out, size_t *next_pos) {
	if (matches_at(buf, start, end, "true", 4)) {
		*out = true;
		*next_pos = start + 4;
		return true;
	}
	if (matches_at(buf, start, end, "false", 5)) {
		*out = false;
		*next_pos = start + 5;
		return true;
	}
	return false;
}

typedef struct {
	size_t parent_start;
	size_t parent_len;
	bool has_parent;
	size_t ts_start;
	size_t ts_len;
	size_t next_pos;
} ParentTsParsed;

static bool parse_parent_and_ts(const uint8_t *buf, size_t start, size_t end, ParentTsParsed *out) {
	if (!matches_at(buf, start, end, ",\"parentId\":", 12)) return false;
	size_t p = start + 12;
	if (matches_at(buf, p, end, "null", 4)) {
		out->has_parent = false;
		out->parent_start = 0;
		out->parent_len = 0;
		p += 4;
	} else {
		int64_t pq = parse_plain_json_str(buf, p, end);
		if (pq < 0) return false;
		out->has_parent = true;
		out->parent_start = p + 1;
		out->parent_len = (size_t)pq - (p + 1);
		p = (size_t)pq + 1;
	}
	if (!matches_at(buf, p, end, ",\"timestamp\":\"", 14)) return false;
	int64_t tq = parse_plain_json_str(buf, p + 13, end);
	if (tq < 0) return false;
	out->ts_start = p + 14;
	out->ts_len = (size_t)tq - (p + 14);
	out->next_pos = (size_t)tq + 1;
	return true;
}

/* Scan assistant content array `[...]` for `{ "type": "text", "text": "..." }` block
 * with non-whitespace text, matching JS `scanAssistantContentHasText` 1:1.
 * Returns: 1 = hasText true, 0 = hasText false, -1 = unknown/ambiguous.
 */
static int scan_assistant_has_text(const uint8_t *buf, size_t start, size_t end) {
	if (start >= end) return 0;
	if (find_bytes(buf + start, end - start, "\"text\"", 6) == NULL &&
	    find_bytes(buf + start, end - start, "\\u", 2) == NULL) {
		return 0;
	}
	size_t i = start;
	bool uncertain = false;
	while (i < end) {
		i = skip_ws(buf, i, end);
		if (i >= end) break;
		if (buf[i] != '{') return -1;
		i++;
		bool is_type_text = false;
		int text_state = 0; /* 0 = empty/ws, 1 = visible non-ws, 2 = uncertain */
		while (i < end) {
			i = skip_ws(buf, i, end);
			if (i >= end) return -1;
			if (buf[i] == '}') { i++; break; }
			if (buf[i] != '"') return -1;
			int64_t key_end = skip_json_string(buf, i, end);
			if (key_end < 0) return -1;
			size_t key_len = (size_t)key_end - i - 1;
			if (key_len >= 9 && key_len <= 24 && memchr(buf + i + 1, '\\', key_len) != NULL) return -1;
			bool is_type_key = (key_len == 4 && memcmp(buf + i + 1, "type", 4) == 0);
			bool is_text_key = (key_len == 4 && memcmp(buf + i + 1, "text", 4) == 0);
			i = skip_ws(buf, (size_t)key_end + 1, end);
			if (i >= end || buf[i] != ':') return -1;
			i = skip_ws(buf, i + 1, end);
			if (i >= end) return -1;
			uint8_t vb = buf[i];
			if (vb == '"') {
				int64_t val_end = skip_json_string(buf, i, end);
				if (val_end < 0) return -1;
				size_t vlen = (size_t)val_end - i - 1;
				if (is_type_key) {
					if (vlen >= 9 && vlen <= 24 && memchr(buf + i + 1, '\\', vlen) != NULL) return -1;
					is_type_text = (vlen == 4 && memcmp(buf + i + 1, "text", 4) == 0);
				} else if (is_text_key) {
					int st = 0;
					for (size_t k = i + 1; k < (size_t)val_end; k++) {
						uint8_t b = buf[k];
						if (b == '\\') {
							k++;
							if (k >= (size_t)val_end) return -1;
							uint8_t esc = buf[k];
							if (esc == '"' || esc == '\\' || esc == '/' || esc == 'b') {
								st = 1;
								break;
							}
							if (esc == 'n' || esc == 'r' || esc == 't' || esc == 'f') {
								continue;
							}
							st = 2;
						} else if (b >= 0x21u && b <= 0x7eu) {
							st = 1;
							break;
						} else if (b == ' ' || b == '\t' || b == '\n' || b == '\r') {
							continue;
						} else {
							st = 2;
						}
					}
					text_state = st;
				}
				i = (size_t)val_end + 1;
			} else if (vb == '{' || vb == '[') {
				if (is_type_key) is_type_text = false;
				if (is_text_key) text_state = 0;
				int64_t next = skip_json_container(buf, i, end);
				if (next < 0) return -1;
				i = (size_t)next;
			} else {
				if (is_type_key) is_type_text = false;
				if (is_text_key) text_state = 0;
				while (i < end && buf[i] != ',' && buf[i] != '}' &&
				       buf[i] != ' ' && buf[i] != '\t' && buf[i] != '\n' && buf[i] != '\r') {
					i++;
				}
			}
			i = skip_ws(buf, i, end);
			if (i < end && buf[i] == ',') i++;
			else if (i >= end || buf[i] != '}') return -1;
		}
		if (is_type_text) {
			if (text_state == 1) return 1;
			if (text_state == 2) uncertain = true;
		}
		i = skip_ws(buf, i, end);
		if (i < end) {
			if (buf[i] == ',') i++;
			else return -1;
		}
	}
	return uncertain ? -1 : 0;
}

static bool parse_usage_obj(
	const uint8_t *buf,
	size_t start,
	size_t end,
	double out_usage[10],
	double *out_reasoning,
	uint32_t *out_uflags,
	size_t *next_pos
) {
	if (start >= end || buf[start] != '{') return false;
	for (int k = 0; k < 10; k++) out_usage[k] = 0.0;
	*out_reasoning = (double)NAN;
	*out_uflags = 0;
	uint32_t seen_mask = 0;
	size_t i = start + 1;
	while (i < end) {
		i = skip_ws(buf, i, end);
		if (i >= end) return false;
		if (buf[i] == '}') {
			*next_pos = i + 1;
			/* Require input, output, cacheRead, cacheWrite, totalTokens, cost (bits 0..5) */
			return (seen_mask & 0x3Fu) == 0x3Fu;
		}
		int64_t kq = parse_plain_json_str(buf, i, end);
		if (kq < 0) return false;
		const uint8_t *kp = buf + i + 1;
		size_t klen = (size_t)kq - (i + 1);
		i = skip_ws(buf, (size_t)kq + 1, end);
		if (i >= end || buf[i] != ':') return false;
		i = skip_ws(buf, i + 1, end);
		if (i >= end) return false;

		if (klen == 4 && memcmp(kp, "cost", 4) == 0) {
			if (buf[i] != '{') return false;
			i++;
			uint32_t cost_mask = 0;
			while (i < end) {
				i = skip_ws(buf, i, end);
				if (i >= end) return false;
				if (buf[i] == '}') { i++; break; }
				int64_t ckq = parse_plain_json_str(buf, i, end);
				if (ckq < 0) return false;
				const uint8_t *ckp = buf + i + 1;
				size_t cklen = (size_t)ckq - (i + 1);
				i = skip_ws(buf, (size_t)ckq + 1, end);
				if (i >= end || buf[i] != ':') return false;
				i = skip_ws(buf, i + 1, end);
				if (cklen == 17 && memcmp(ckp, "totalFromProvider", 17) == 0) {
					bool bv = false; size_t bn = 0;
					if (!parse_bool_at(buf, i, end, &bv, &bn)) return false;
					if (bv) *out_uflags |= 4u;
					i = bn;
				} else {
					double cv = 0.0;
					size_t cn = 0;
					if (!parse_json_double(buf, i, end, &cv, &cn)) return false;
					i = cn;
					if (cklen == 5 && memcmp(ckp, "input", 5) == 0) { out_usage[5] = cv; cost_mask |= 1u; }
					else if (cklen == 6 && memcmp(ckp, "output", 6) == 0) { out_usage[6] = cv; cost_mask |= 2u; }
					else if (cklen == 9 && memcmp(ckp, "cacheRead", 9) == 0) { out_usage[7] = cv; cost_mask |= 4u; }
					else if (cklen == 10 && memcmp(ckp, "cacheWrite", 10) == 0) { out_usage[8] = cv; cost_mask |= 8u; }
					else if (cklen == 5 && memcmp(ckp, "total", 5) == 0) { out_usage[9] = cv; cost_mask |= 16u; }
					else return false;
				}
				i = skip_ws(buf, i, end);
				if (i < end && buf[i] == ',') i++;
				else if (i >= end || buf[i] != '}') return false;
			}
			if (cost_mask != 0x1Fu) return false;
			seen_mask |= (1u << 5);
		} else if (klen == 15 && memcmp(kp, "costUnavailable", 15) == 0) {
			bool bv = false; size_t bn = 0;
			if (!parse_bool_at(buf, i, end, &bv, &bn)) return false;
			if (bv) *out_uflags |= 1u;
			i = bn;
		} else {
			double v = 0.0;
			size_t n = 0;
			if (!parse_json_double(buf, i, end, &v, &n)) return false;
			i = n;
			if (klen == 5 && memcmp(kp, "input", 5) == 0) { out_usage[0] = v; seen_mask |= 1u; }
			else if (klen == 6 && memcmp(kp, "output", 6) == 0) { out_usage[1] = v; seen_mask |= 2u; }
			else if (klen == 9 && memcmp(kp, "cacheRead", 9) == 0) { out_usage[2] = v; seen_mask |= 4u; }
			else if (klen == 10 && memcmp(kp, "cacheWrite", 10) == 0) { out_usage[3] = v; seen_mask |= 8u; }
			else if (klen == 11 && memcmp(kp, "totalTokens", 11) == 0) { out_usage[4] = v; seen_mask |= 16u; }
			else if (klen == 9 && memcmp(kp, "reasoning", 9) == 0) { *out_reasoning = v; *out_uflags |= 2u; }
			else return false;
		}
		i = skip_ws(buf, i, end);
		if (i < end && buf[i] == ',') i++;
		else if (i >= end || buf[i] != '}') return false;
	}
	return false;
}

typedef struct {
	size_t api_start, api_len;
	size_t prov_start, prov_len;
	size_t model_start, model_len;
	size_t stop_start, stop_len;
	double usage[10];
	double reasoning;
	uint32_t usage_flags;
	double timestamp;
	bool has_extra_tail;
} AsstTailParsed;

static bool parse_assistant_tail(const uint8_t *buf, size_t start, size_t tail_end, AsstTailParsed *out) {
	memset(out, 0, sizeof(*out));
	uint32_t req = 0;
	size_t i = start;
	while (i < tail_end) {
		i = skip_ws(buf, i, tail_end);
		if (i >= tail_end) break;
		int64_t kq = parse_plain_json_str(buf, i, tail_end);
		if (kq < 0) return false;
		const uint8_t *kp = buf + i + 1;
		size_t klen = (size_t)kq - (i + 1);
		i = skip_ws(buf, (size_t)kq + 1, tail_end);
		if (i >= tail_end || buf[i] != ':') return false;
		i = skip_ws(buf, i + 1, tail_end);
		if (i >= tail_end) return false;

		if (klen == 3 && memcmp(kp, "api", 3) == 0) {
			int64_t vq = parse_plain_json_str(buf, i, tail_end);
			if (vq < 0) return false;
			out->api_start = i + 1; out->api_len = (size_t)vq - (i + 1); req |= 1u; i = (size_t)vq + 1;
		} else if (klen == 8 && memcmp(kp, "provider", 8) == 0) {
			int64_t vq = parse_plain_json_str(buf, i, tail_end);
			if (vq < 0) return false;
			out->prov_start = i + 1; out->prov_len = (size_t)vq - (i + 1); req |= 2u; i = (size_t)vq + 1;
		} else if (klen == 5 && memcmp(kp, "model", 5) == 0) {
			int64_t vq = parse_plain_json_str(buf, i, tail_end);
			if (vq < 0) return false;
			out->model_start = i + 1; out->model_len = (size_t)vq - (i + 1); req |= 4u; i = (size_t)vq + 1;
		} else if (klen == 10 && memcmp(kp, "stopReason", 10) == 0) {
			int64_t vq = parse_plain_json_str(buf, i, tail_end);
			if (vq < 0) return false;
			out->stop_start = i + 1; out->stop_len = (size_t)vq - (i + 1); req |= 8u; i = (size_t)vq + 1;
		} else if (klen == 5 && memcmp(kp, "usage", 5) == 0) {
			size_t un = 0;
			if (!parse_usage_obj(buf, i, tail_end, out->usage, &out->reasoning, &out->usage_flags, &un)) return false;
			req |= 16u; i = un;
		} else if (klen == 9 && memcmp(kp, "timestamp", 9) == 0) {
			uint64_t ts = 0; size_t tn = 0;
			if (!parse_nonneg_u64(buf, i, tail_end, &ts, &tn)) return false;
			out->timestamp = (double)ts; req |= 32u; i = tn;
		} else {
			/* Fallback if errorMessage is present so TreeSelector displays it without extra disk reads */
			if (klen == 12 && memcmp(kp, "errorMessage", 12) == 0) return false;
			out->has_extra_tail = true;
			uint8_t vb = buf[i];
			if (vb == '"') {
				int64_t ve = skip_json_string(buf, i, tail_end);
				if (ve < 0) return false;
				i = (size_t)ve + 1;
			} else if (vb == '{' || vb == '[') {
				int64_t next = skip_json_container(buf, i, tail_end);
				if (next < 0) return false;
				i = (size_t)next;
			} else {
				while (i < tail_end && buf[i] != ',' && buf[i] != '}' &&
				       buf[i] != ' ' && buf[i] != '\t' && buf[i] != '\n' && buf[i] != '\r') {
					i++;
				}
			}
		}
		i = skip_ws(buf, i, tail_end);
		if (i < tail_end) {
			if (buf[i] == ',') i++;
			else return false;
		}
	}
	return req == 0x3Fu;
}

#define MAX_STR_POOL_ITEMS 2048u

typedef struct {
	ByteBuf data;
	uint32_t offs[MAX_STR_POOL_ITEMS];
	uint16_t lens[MAX_STR_POOL_ITEMS];
	uint32_t count;
} SmallStrPool;

static void pool_init(SmallStrPool *p) {
	bb_init(&p->data, 4096);
	p->count = 0;
}

static void pool_free(SmallStrPool *p) {
	bb_free(&p->data);
	p->count = 0;
}

static int32_t pool_intern(SmallStrPool *p, const uint8_t *s, size_t len) {
	if (len > 65535u) return -1;
	for (uint32_t i = 0; i < p->count; i++) {
		if (p->lens[i] == len && (len == 0 || memcmp(p->data.data + p->offs[i], s, len) == 0)) {
			return (int32_t)i;
		}
	}
	if (p->count >= MAX_STR_POOL_ITEMS) return -1;
	uint32_t idx = p->count;
	p->offs[idx] = (uint32_t)p->data.len;
	p->lens[idx] = (uint16_t)len;
	bb_append(&p->data, s, len);
	if (p->data.oom) return -1;
	p->count++;
	return (int32_t)idx;
}

typedef struct {
	const uint8_t *base;
	size_t chunk_start;
	size_t chunk_end;
	ByteBuf rows;
	ByteBuf assts;
	ByteBuf strings;
	ByteBuf tcids;
	SmallStrPool pool;
	uint32_t row_count;
	uint32_t asst_count;
	bool failed;
} FileChunkWork;

static inline uint32_t push_str_chunk(ByteBuf *strings, const uint8_t *p, size_t len) {
	uint32_t off = (uint32_t)strings->len;
	bb_append(strings, p, len);
	return off;
}

static int64_t find_unescaped_boundary(
	const uint8_t *buf,
	size_t search_start,
	size_t end,
	const char *needle,
	size_t nlen
) {
	size_t pos = search_start;
	while (pos < end) {
		const uint8_t *hit = find_bytes(buf + pos, end - pos, needle, nlen);
		if (!hit) return -1;
		size_t abs_pos = (size_t)(hit - buf);
		size_t bs = 0;
		for (size_t k = abs_pos; k > search_start && buf[k - 1] == '\\'; k--) {
			bs++;
		}
		if ((bs & 1u) == 0u) return (int64_t)abs_pos;
		pos = abs_pos + 1;
	}
	return -1;
}

static void *file_chunk_worker(void *arg) {
	FileChunkWork *w = (FileChunkWork *)arg;
	const uint8_t *base = w->base;
	size_t pos = w->chunk_start;
	size_t end = w->chunk_end;
	bb_init(&w->rows, 8192 * sizeof(PackedSessionRow));
	bb_init(&w->assts, 2048 * sizeof(PackedAssistantData));
	bb_init(&w->strings, 128 * 1024);
	bb_init(&w->tcids, 64 * 1024);
	pool_init(&w->pool);

	const uint8_t *prev_id_ptr = NULL;
	size_t prev_id_len = 0;

	while (pos < end) {
		const uint8_t *nl = (const uint8_t *)memchr(base + pos, '\n', end - pos);
		size_t line_end = nl ? (size_t)(nl - base) : end;
		size_t next_pos = nl ? line_end + 1 : end;
		size_t raw_len = line_end - pos;
		if (raw_len == 0) { pos = next_pos; continue; }
		size_t trimmed = (raw_len > 0 && base[line_end - 1] == '\r') ? line_end - 1 : line_end;
		size_t trimmed_len = trimmed - pos;
		if (trimmed_len == 0) { pos = next_pos; continue; }

		PackedSessionRow row;
		memset(&row, 0, sizeof(row));
		row.offset = (uint64_t)pos;
		row.length = (uint32_t)raw_len;
		row.kind = ROW_KIND_FALLBACK;
		row.ts_ms = (double)NAN;
		row.msg_ts = (double)NAN;
		row.duration_ms = (double)NAN;

		if (trimmed_len >= 128 && base[pos] == '{' && base[trimmed - 1] == '}') {
			uint8_t tb = base[pos + 9];

			if (tb == 'c' && matches_at(base, pos, trimmed, "{\"type\":\"custom\",\"customType\":\"", 31)) {
				/* 1. Custom entry */
				size_t head_lim = (pos + 512 < trimmed) ? (pos + 512) : trimmed;
				int64_t ctq = parse_plain_json_str(base, pos + 30, head_lim);
				if (ctq >= 0 && matches_at(base, (size_t)ctq + 1, head_lim, ",\"data\":", 8)) {
					size_t data_start = (size_t)ctq + 9;
					size_t ts_search = (trimmed > pos + 180) ? (trimmed - 180) : pos;
					const uint8_t *id_hit = rfind_bytes(base + ts_search, trimmed - ts_search, ",\"id\":\"", 7);
					if (id_hit && (size_t)(id_hit - base) > data_start) {
						size_t id_pos = (size_t)(id_hit - base);
						int64_t idq = parse_plain_json_str(base, id_pos + 6, trimmed);
						ParentTsParsed pt;
						if (idq >= 0 && parse_parent_and_ts(base, (size_t)idq + 1, trimmed, &pt) && pt.next_pos == trimmed - 1) {
							const uint8_t *idp = base + id_pos + 7;
							size_t idl = (size_t)idq - (id_pos + 7);
							const uint8_t *ctp = base + pos + 31;
							size_t ctl = (size_t)ctq - (pos + 31);
							if (idl <= 65535 && ctl <= 65535) {
								int32_t pid_ct = pool_intern(&w->pool, ctp, ctl);
								if (pid_ct >= 0) {
									row.kind = ROW_KIND_CUSTOM;
									row.id_off = push_str_chunk(&w->strings, idp, idl);
									row.id_len = (uint16_t)idl;
									row.pool_id = (uint16_t)pid_ct;
									if (pt.has_parent) {
										row.flags |= ROW_FLAG_HAS_PARENT;
										if (prev_id_ptr && pt.parent_len == prev_id_len && memcmp(base + pt.parent_start, prev_id_ptr, prev_id_len) == 0) {
											row.flags |= ROW_FLAG_PARENT_IS_PREV;
										} else if (pt.parent_len <= 65535) {
											row.parent_off = push_str_chunk(&w->strings, base + pt.parent_start, pt.parent_len);
											row.parent_len = (uint16_t)pt.parent_len;
										} else {
											row.kind = ROW_KIND_FALLBACK;
										}
									}
									if (row.kind != ROW_KIND_FALLBACK) {
										double ms = parse_canonical_iso_ms(base + pt.ts_start, pt.ts_len);
										if (!isnan(ms)) {
											row.ts_ms = ms;
										} else if (pt.ts_len <= 65535) {
											row.ts_str_off = push_str_chunk(&w->strings, base + pt.ts_start, pt.ts_len);
											row.ts_str_len = (uint16_t)pt.ts_len;
										} else {
											row.kind = ROW_KIND_FALLBACK;
										}
									}
									if (row.kind != ROW_KIND_FALLBACK) {
										prev_id_ptr = idp;
										prev_id_len = idl;
									}
								}
							}
						}
					}
				}
			} else if (tb == 'c' && matches_at(base, pos, trimmed, "{\"type\":\"custom_message\",\"customType\":\"", 39)) {
				/* 2. Custom message entry (no-details fast path + with-details check) */
				size_t head_lim = (pos + 512 < trimmed) ? (pos + 512) : trimmed;
				int64_t ctq = parse_plain_json_str(base, pos + 38, head_lim);
				if (ctq >= 0 && matches_at(base, (size_t)ctq + 1, head_lim, ",\"content\":", 11)) {
					size_t content_start = (size_t)ctq + 12;
					if (content_start < head_lim && (base[content_start] == '"' || base[content_start] == '[')) {
						bool matched_cm = false;
						bool cm_disp = false;
						bool cm_has_details = false;
						const uint8_t *idp = NULL;
						size_t idl = 0;
						ParentTsParsed pt;
						memset(&pt, 0, sizeof(pt));

						/* Case A: no details */
						size_t disp_search = (trimmed > pos + 200) ? (trimmed - 200) : pos;
						const uint8_t *disp_hit = rfind_bytes(base + disp_search, trimmed - disp_search, ",\"display\":", 11);
						if (disp_hit && (size_t)(disp_hit - base) > content_start) {
							size_t disp_pos = (size_t)(disp_hit - base);
							uint8_t prev_b = base[disp_pos - 1];
							size_t after_bool = 0;
							if ((prev_b == '"' || prev_b == ']') && parse_bool_at(base, disp_pos + 11, trimmed, &cm_disp, &after_bool) &&
							    matches_at(base, after_bool, trimmed, ",\"id\":\"", 7)) {
								int64_t idq = parse_plain_json_str(base, after_bool + 6, trimmed);
								if (idq >= 0 && parse_parent_and_ts(base, (size_t)idq + 1, trimmed, &pt) && pt.next_pos == trimmed - 1) {
									idp = base + after_bool + 7;
									idl = (size_t)idq - (after_bool + 7);
									matched_cm = true;
								}
							}
						}

						/* Case B: with details */
						if (!matched_cm) {
							size_t id_search = (trimmed > pos + 180) ? (trimmed - 180) : pos;
							if (id_search <= content_start) id_search = content_start + 1;
							const uint8_t *id_hit = (id_search < trimmed)
								? rfind_bytes(base + id_search, trimmed - id_search, ",\"id\":\"", 7)
								: NULL;
							if (id_hit && (size_t)(id_hit - base) > content_start) {
								size_t id_pos = (size_t)(id_hit - base);
								int64_t idq = parse_plain_json_str(base, id_pos + 6, trimmed);
								if (idq >= 0 && parse_parent_and_ts(base, (size_t)idq + 1, trimmed, &pt) && pt.next_pos == trimmed - 1) {
									const uint8_t *mid = base + content_start;
									size_t mid_len = id_pos - content_start;
									const uint8_t *t_first = find_bytes(mid, mid_len, ",\"display\":true,\"details\":", 26);
									const uint8_t *f_first = find_bytes(mid, mid_len, ",\"display\":false,\"details\":", 27);
									if ((t_first != NULL) != (f_first != NULL)) {
										const uint8_t *hit = t_first ? t_first : f_first;
										const uint8_t *last = t_first
											? rfind_bytes(mid, mid_len, ",\"display\":true,\"details\":", 26)
											: rfind_bytes(mid, mid_len, ",\"display\":false,\"details\":", 27);
										if (hit == last && hit > mid) {
											uint8_t prev_b = hit[-1];
											if (prev_b == '"' || prev_b == ']') {
												cm_disp = (t_first != NULL);
												cm_has_details = true;
												idp = base + id_pos + 7;
												idl = (size_t)idq - (id_pos + 7);
												matched_cm = true;
											}
										}
									}
								}
							}
						}

						if (matched_cm) {
							const uint8_t *ctp = base + pos + 39;
							size_t ctl = (size_t)ctq - (pos + 39);
							int32_t pid_ct = (idl <= 65535 && ctl <= 65535) ? pool_intern(&w->pool, ctp, ctl) : -1;
							if (pid_ct >= 0) {
								row.kind = ROW_KIND_CUSTOM_MSG;
								if (cm_disp) row.flags |= ROW_FLAG_BOOL_VAL;
								if (cm_has_details) row.flags |= ROW_FLAG_HAS_DETAILS;
								row.id_off = push_str_chunk(&w->strings, idp, idl);
								row.id_len = (uint16_t)idl;
								row.pool_id = (uint16_t)pid_ct;
								if (pt.has_parent) {
									row.flags |= ROW_FLAG_HAS_PARENT;
									if (prev_id_ptr && pt.parent_len == prev_id_len && memcmp(base + pt.parent_start, prev_id_ptr, prev_id_len) == 0) {
										row.flags |= ROW_FLAG_PARENT_IS_PREV;
									} else if (pt.parent_len <= 65535) {
										row.parent_off = push_str_chunk(&w->strings, base + pt.parent_start, pt.parent_len);
										row.parent_len = (uint16_t)pt.parent_len;
									} else {
										row.kind = ROW_KIND_FALLBACK;
									}
								}
								if (row.kind != ROW_KIND_FALLBACK) {
									double ms = parse_canonical_iso_ms(base + pt.ts_start, pt.ts_len);
									if (!isnan(ms)) row.ts_ms = ms;
									else if (pt.ts_len <= 65535) {
										row.ts_str_off = push_str_chunk(&w->strings, base + pt.ts_start, pt.ts_len);
										row.ts_str_len = (uint16_t)pt.ts_len;
									} else row.kind = ROW_KIND_FALLBACK;
								}
								if (row.kind != ROW_KIND_FALLBACK) {
									prev_id_ptr = idp;
									prev_id_len = idl;
								}
							}
						}
					}
				}
			} else if (tb == 'c' && trimmed_len >= 1536 && MATCHES_LIT(base, pos, trimmed, "{\"type\":\"compaction\",\"id\":\"")) {
				/* 2c. Compaction entry (>= 1.5 KiB) */
				size_t head_lim = (pos + 512 < trimmed) ? (pos + 512) : trimmed;
				int64_t idq = parse_plain_json_str(base, pos + 26, head_lim);
				ParentTsParsed pt;
				if (idq >= 0 && parse_parent_and_ts(base, (size_t)idq + 1, head_lim, &pt) &&
				    MATCHES_LIT(base, pt.next_pos, trimmed, ",\"summary\":\"")) {
					size_t summary_start = pt.next_pos + 12;
					int64_t fk_b = find_unescaped_boundary(base, summary_start, trimmed, "\",\"firstKeptEntryId\":\"", 22);
					if (fk_b >= 0) {
						size_t fk_qstart = (size_t)fk_b + 21;
						size_t fk_lim = (fk_qstart + 256 < trimmed) ? (fk_qstart + 256) : trimmed;
						int64_t fkq = parse_plain_json_str(base, fk_qstart, fk_lim);
						if (fkq >= 0 && MATCHES_LIT(base, (size_t)fkq + 1, trimmed, ",\"tokensBefore\":")) {
							uint64_t tok_before = 0;
							size_t after_tok = 0;
							if (parse_nonneg_u64(base, (size_t)fkq + 17, trimmed, &tok_before, &after_tok)) {
								const uint8_t *idp = base + pos + 27;
								size_t idl = (size_t)idq - (pos + 27);
								const uint8_t *fkp = base + fk_qstart + 1;
								size_t fkl = (size_t)fkq - (fk_qstart + 1);
								bool matched_comp = false;
								bool comp_has_details = false;
								bool comp_from_hook = false;
								bool comp_has_sys = false;
								double comp_usage[10] = {0};
								double comp_reasoning = (double)NAN;
								uint32_t comp_uflags = 0;

								if (after_tok == trimmed - 1) {
									matched_comp = true;
								} else if (MATCHES_LIT(base, after_tok, trimmed, ",\"details\":")) {
									size_t details_start = after_tok + 11;
									const uint8_t *sys_hit = rfind_bytes(base + details_start, trimmed - details_start, ",\"systemMessage\":{\"role\":\"system\",", 34);
									comp_has_sys = (sys_hit != NULL);
									size_t usage_lim = comp_has_sys ? (size_t)(sys_hit - base) : (trimmed - 1);
									if (usage_lim > details_start) {
										size_t usearch = (usage_lim > details_start + 400) ? (usage_lim - 400) : details_start;
										const uint8_t *uhit = rfind_bytes(base + usearch, usage_lim - usearch, ",\"usage\":{\"input\":", 18);
										if (uhit) {
											size_t uobj_start = (size_t)(uhit - base) + 9;
											size_t after_u = 0;
											if (parse_usage_obj(base, uobj_start, usage_lim, comp_usage, &comp_reasoning, &comp_uflags, &after_u) &&
											    MATCHES_LIT(base, after_u, usage_lim, ",\"fromHook\":")) {
												size_t after_fh = 0;
												if (parse_bool_at(base, after_u + 12, usage_lim, &comp_from_hook, &after_fh) &&
												    after_fh == usage_lim) {
													comp_has_details = true;
													matched_comp = true;
												}
											}
										}
									}
								}

								if (matched_comp && idl <= 65535 && fkl <= 65535) {
									row.kind = ROW_KIND_COMPACTION;
									row.msg_ts = (double)tok_before;
									if (comp_has_details) row.flags |= (ROW_FLAG_HAS_DETAILS | ROW_FLAG_HAS_DURATION);
									if (comp_from_hook) row.flags |= ROW_FLAG_BOOL_VAL;
									if (comp_has_sys) row.flags |= ROW_FLAG_HAS_TEXT;
									row.id_off = push_str_chunk(&w->strings, idp, idl);
									row.id_len = (uint16_t)idl;
									row.aux_off = push_str_chunk(&w->strings, fkp, fkl);
									row.aux_len = (uint16_t)fkl;
									if (pt.has_parent) {
										row.flags |= ROW_FLAG_HAS_PARENT;
										if (prev_id_ptr && pt.parent_len == prev_id_len && memcmp(base + pt.parent_start, prev_id_ptr, prev_id_len) == 0) {
											row.flags |= ROW_FLAG_PARENT_IS_PREV;
										} else if (pt.parent_len <= 65535) {
											row.parent_off = push_str_chunk(&w->strings, base + pt.parent_start, pt.parent_len);
											row.parent_len = (uint16_t)pt.parent_len;
										} else row.kind = ROW_KIND_FALLBACK;
									}
									if (row.kind != ROW_KIND_FALLBACK) {
										double ms = parse_canonical_iso_ms(base + pt.ts_start, pt.ts_len);
										if (!isnan(ms)) row.ts_ms = ms;
										else if (pt.ts_len <= 65535) {
											row.ts_str_off = push_str_chunk(&w->strings, base + pt.ts_start, pt.ts_len);
											row.ts_str_len = (uint16_t)pt.ts_len;
										} else row.kind = ROW_KIND_FALLBACK;
									}
									if (row.kind != ROW_KIND_FALLBACK) {
										if (comp_has_details) {
											PackedAssistantData ad;
											memset(&ad, 0, sizeof(ad));
											ad.row_idx = w->row_count;
											ad.api_id = POOL_NONE;
											ad.prov_id = POOL_NONE;
											ad.model_id = POOL_NONE;
											ad.stop_id = POOL_NONE;
											ad.usage_flags = comp_uflags;
											memcpy(ad.usage, comp_usage, sizeof(ad.usage));
											ad.reasoning = comp_reasoning;
											bb_append(&w->assts, &ad, sizeof(ad));
											w->asst_count++;
										}
										prev_id_ptr = idp;
										prev_id_len = idl;
									}
								}
							}
						}
					}
				}
			} else if (tb == 'm' && trimmed_len >= 256 && base[trimmed - 2] == '}' &&
			           matches_at(base, pos, trimmed, "{\"type\":\"message\",\"id\":\"", 24)) {
				size_t head_lim = (pos + 768 < trimmed) ? (pos + 768) : trimmed;
				int64_t idq = parse_plain_json_str(base, pos + 23, head_lim);
				ParentTsParsed pt;
				if (idq >= 0 && parse_parent_and_ts(base, (size_t)idq + 1, head_lim, &pt)) {
					const uint8_t *idp = base + pos + 24;
					size_t idl = (size_t)idq - (pos + 24);
					size_t after_ts = pt.next_pos;

					if (MATCHES_LIT(base, after_ts, head_lim, ",\"message\":{\"role\":\"toolResult\",\"toolCallId\":\"")) {
						/* 3. toolResult */
						int64_t tcq = parse_plain_json_str(base, after_ts + 45, head_lim);
						if (tcq >= 0 && MATCHES_LIT(base, (size_t)tcq + 1, head_lim, ",\"toolName\":\"")) {
							int64_t tnq = parse_plain_json_str(base, (size_t)tcq + 13, head_lim);
							if (tnq >= 0 && matches_at(base, (size_t)tnq + 1, head_lim, ",\"content\":[", 12)) {
								size_t content_start = (size_t)tnq + 13;
								size_t tail_search = (trimmed - 1 > pos + 128) ? (trimmed - 1 - 128) : pos;
								const uint8_t *err_hit = rfind_bytes(base + tail_search, (trimmed - 1) - tail_search, ",\"isError\":", 11);
								if (err_hit && (size_t)(err_hit - base) > content_start) {
									size_t err_pos = (size_t)(err_hit - base);
									bool is_err = false;
									size_t after_err = 0;
									if (parse_bool_at(base, err_pos + 11, trimmed - 1, &is_err, &after_err)) {
										bool has_dur = false;
										double dur_val = (double)NAN;
										if (matches_at(base, after_err, trimmed - 1, ",\"durationMs\":", 14)) {
											size_t dn = 0;
											if (parse_json_double(base, after_err + 14, trimmed - 1, &dur_val, &dn) && dur_val >= 0.0) {
												has_dur = true;
												after_err = dn;
											} else {
												after_err = trimmed; /* force miss */
											}
										}
										uint64_t msg_ts_u = 0;
										size_t after_mts = 0;
										if (matches_at(base, after_err, trimmed - 1, ",\"timestamp\":", 13) &&
										    parse_nonneg_u64(base, after_err + 13, trimmed - 1, &msg_ts_u, &after_mts) &&
										    after_mts == trimmed - 2) {
											bool has_details = find_bytes(base + content_start, err_pos - content_start, "],\"details\":", 12) != NULL;
											if (has_details || base[err_pos - 1] == ']') {
												const uint8_t *tcidp = base + after_ts + 46;
												size_t tcidl = (size_t)tcq - (after_ts + 46);
												const uint8_t *tnp = base + (size_t)tcq + 14;
												size_t tnl = (size_t)tnq - ((size_t)tcq + 14);
												int32_t pid_tn = (idl <= 65535 && tnl <= 65535 && tcidl <= 65535)
													? pool_intern(&w->pool, tnp, tnl)
													: -1;
												if (pid_tn >= 0) {
													row.kind = ROW_KIND_TOOL_RESULT;
													if (is_err) row.flags |= ROW_FLAG_BOOL_VAL;
													if (has_details) row.flags |= ROW_FLAG_HAS_DETAILS;
													if (has_dur) { row.flags |= ROW_FLAG_HAS_DURATION; row.duration_ms = dur_val; }
													row.msg_ts = (double)msg_ts_u;
													row.id_off = push_str_chunk(&w->strings, idp, idl);
													row.id_len = (uint16_t)idl;
													row.pool_id = (uint16_t)pid_tn;
													row.aux_off = push_str_chunk(&w->tcids, tcidp, tcidl);
													row.aux_len = (uint16_t)tcidl;
													if (pt.has_parent) {
														row.flags |= ROW_FLAG_HAS_PARENT;
														if (prev_id_ptr && pt.parent_len == prev_id_len && memcmp(base + pt.parent_start, prev_id_ptr, prev_id_len) == 0) {
															row.flags |= ROW_FLAG_PARENT_IS_PREV;
														} else if (pt.parent_len <= 65535) {
															row.parent_off = push_str_chunk(&w->strings, base + pt.parent_start, pt.parent_len);
															row.parent_len = (uint16_t)pt.parent_len;
														} else row.kind = ROW_KIND_FALLBACK;
													}
													if (row.kind != ROW_KIND_FALLBACK) {
														double ms = parse_canonical_iso_ms(base + pt.ts_start, pt.ts_len);
														if (!isnan(ms)) row.ts_ms = ms;
														else if (pt.ts_len <= 65535) {
															row.ts_str_off = push_str_chunk(&w->strings, base + pt.ts_start, pt.ts_len);
															row.ts_str_len = (uint16_t)pt.ts_len;
														} else row.kind = ROW_KIND_FALLBACK;
													}
													if (row.kind != ROW_KIND_FALLBACK) {
														prev_id_ptr = idp;
														prev_id_len = idl;
													}
												}
											}
										}
									}
								}
							}
						}
					} else if (matches_at(base, after_ts, head_lim, ",\"message\":{\"role\":\"assistant\",\"content\":[", 42)) {
						/* 4. assistant */
						size_t content_start = after_ts + 42;
						size_t tail_lim = trimmed - 1;
						size_t fast_start = (tail_lim > content_start + 1536) ? (tail_lim - 1536) : content_start;
						const uint8_t *api_hit = rfind_bytes(base + fast_start, tail_lim - fast_start, "],\"api\":\"", 9);
						if (!api_hit && fast_start > content_start) {
							size_t extra_end = fast_start + 9;
							if (extra_end > tail_lim) extra_end = tail_lim;
							api_hit = rfind_bytes(base + content_start, extra_end - content_start, "],\"api\":\"", 9);
						}
						if (api_hit && (size_t)(api_hit - base) >= content_start) {
							size_t api_idx = (size_t)(api_hit - base);
							AsstTailParsed at;
							if (parse_assistant_tail(base, api_idx + 2, trimmed - 2, &at) &&
							    idl <= 65535 && at.api_len <= 65535 && at.prov_len <= 65535 &&
							    at.model_len <= 65535 && at.stop_len <= 65535) {
								int ht = scan_assistant_has_text(base, content_start, api_idx);
								row.kind = ROW_KIND_ASSISTANT;
								if (ht >= 0) {
									row.flags |= ROW_FLAG_HAS_TEXT_KNOWN;
									if (ht == 1) row.flags |= ROW_FLAG_HAS_TEXT;
								}
								if (at.has_extra_tail) row.flags |= ROW_FLAG_ASST_EXTRA_TAIL;
								row.msg_ts = at.timestamp;
								row.id_off = push_str_chunk(&w->strings, idp, idl);
								row.id_len = (uint16_t)idl;
								if (pt.has_parent) {
									row.flags |= ROW_FLAG_HAS_PARENT;
									if (prev_id_ptr && pt.parent_len == prev_id_len && memcmp(base + pt.parent_start, prev_id_ptr, prev_id_len) == 0) {
										row.flags |= ROW_FLAG_PARENT_IS_PREV;
									} else if (pt.parent_len <= 65535) {
										row.parent_off = push_str_chunk(&w->strings, base + pt.parent_start, pt.parent_len);
										row.parent_len = (uint16_t)pt.parent_len;
									} else row.kind = ROW_KIND_FALLBACK;
								}
								if (row.kind != ROW_KIND_FALLBACK) {
									double ms = parse_canonical_iso_ms(base + pt.ts_start, pt.ts_len);
									if (!isnan(ms)) row.ts_ms = ms;
									else if (pt.ts_len <= 65535) {
										row.ts_str_off = push_str_chunk(&w->strings, base + pt.ts_start, pt.ts_len);
										row.ts_str_len = (uint16_t)pt.ts_len;
									} else row.kind = ROW_KIND_FALLBACK;
								}
								if (row.kind != ROW_KIND_FALLBACK) {
									int32_t api_id = pool_intern(&w->pool, base + at.api_start, at.api_len);
									int32_t prov_id = pool_intern(&w->pool, base + at.prov_start, at.prov_len);
									int32_t model_id = pool_intern(&w->pool, base + at.model_start, at.model_len);
									int32_t stop_id = pool_intern(&w->pool, base + at.stop_start, at.stop_len);
									if (api_id >= 0 && prov_id >= 0 && model_id >= 0 && stop_id >= 0) {
										PackedAssistantData ad;
										memset(&ad, 0, sizeof(ad));
										ad.row_idx = w->row_count; /* adjusted to global row idx after join */
										ad.api_id = (uint16_t)api_id;
										ad.prov_id = (uint16_t)prov_id;
										ad.model_id = (uint16_t)model_id;
										ad.stop_id = (uint16_t)stop_id;
										ad.usage_flags = at.usage_flags;
										memcpy(ad.usage, at.usage, sizeof(ad.usage));
										ad.reasoning = at.reasoning;
										bb_append(&w->assts, &ad, sizeof(ad));
										w->asst_count++;
										prev_id_ptr = idp;
										prev_id_len = idl;
									} else {
										row.kind = ROW_KIND_FALLBACK;
									}
								}
							}
						}
					}
				}
			}
		}

		if (row.kind == ROW_KIND_FALLBACK) {
			prev_id_ptr = NULL;
			prev_id_len = 0;
		}
		bb_append(&w->rows, &row, sizeof(row));
		w->row_count++;
		pos = next_pos;
	}

	if (w->rows.oom || w->assts.oom || w->strings.oom || w->tcids.oom || w->pool.data.oom) {
		w->failed = true;
	}
	return NULL;
}

uint8_t *pi_scan_session_file(const char *file_path, uint32_t nthreads, uint64_t *out_len) {
	*out_len = 0;
	if (!file_path) return NULL;
	int fd = open(file_path, O_RDONLY);
	if (fd < 0) return NULL;
	struct stat st;
	if (fstat(fd, &st) != 0 || st.st_size < 1024) {
		close(fd);
		return NULL;
	}
	size_t fsize = (size_t)st.st_size;
	void *m = mmap(NULL, fsize, PROT_READ, MAP_PRIVATE, fd, 0);
	close(fd);
	if (m == MAP_FAILED) return NULL;
	madvise(m, fsize, MADV_SEQUENTIAL);
	const uint8_t *base = (const uint8_t *)m;

	/* Locate line 0 (session header) */
	const uint8_t *nl0 = (const uint8_t *)memchr(base, '\n', fsize);
	size_t hdr_end = nl0 ? (size_t)(nl0 - base) : fsize;
	size_t body_start = nl0 ? hdr_end + 1 : fsize;
	size_t hdr_trim = (hdr_end > 0 && base[hdr_end - 1] == '\r') ? hdr_end - 1 : hdr_end;
	if (!matches_at(base, 0, hdr_trim, "{\"type\":\"session\",\"version\":3,", 30)) {
		munmap(m, fsize);
		return NULL;
	}
	uint32_t file_flags = (base[fsize - 1] != '\n') ? 1u : 0u;

	if (nthreads < 1u) nthreads = 1u;
	if (nthreads > 12u) nthreads = 12u;
	if (fsize < 4u * 1024u * 1024u) nthreads = 1u;

	FileChunkWork chunks[12];
	memset(chunks, 0, sizeof(chunks));
	size_t prev = body_start;
	uint32_t active_chunks = 0;
	for (uint32_t t = 0; t < nthreads; t++) {
		if (prev >= fsize) break;
		size_t target = (t == nthreads - 1u)
			? fsize
			: body_start + ((fsize - body_start) * (size_t)(t + 1u)) / (size_t)nthreads;
		if (target < fsize) {
			const uint8_t *nl = (const uint8_t *)memchr(base + target, '\n', fsize - target);
			target = nl ? (size_t)(nl - base) + 1 : fsize;
		}
		if (target <= prev) continue;
		chunks[active_chunks].base = base;
		chunks[active_chunks].chunk_start = prev;
		chunks[active_chunks].chunk_end = target;
		prev = target;
		active_chunks++;
	}

	if (active_chunks == 1u) {
		file_chunk_worker(&chunks[0]);
	} else if (active_chunks > 1u) {
		pthread_t th[12];
		uint32_t spawned = 0;
		for (uint32_t t = 0; t < active_chunks; t++) {
			if (pthread_create(&th[t], NULL, file_chunk_worker, &chunks[t]) == 0) {
				spawned++;
			} else {
				file_chunk_worker(&chunks[t]);
			}
		}
		for (uint32_t t = 0; t < spawned; t++) {
			pthread_join(th[t], NULL);
		}
	}

	SmallStrPool global_pool;
	pool_init(&global_pool);
	uint16_t *pool_remaps[12];
	memset(pool_remaps, 0, sizeof(pool_remaps));

	bool any_failed = false;
	uint64_t total_rows = 0, total_assts = 0, total_str_bytes = 0, total_tcid_bytes = 0;
	for (uint32_t t = 0; t < active_chunks; t++) {
		if (chunks[t].failed) any_failed = true;
		total_rows += chunks[t].row_count;
		total_assts += chunks[t].asst_count;
		total_str_bytes += chunks[t].strings.len;
		total_tcid_bytes += chunks[t].tcids.len;
		if (!any_failed && chunks[t].pool.count > 0) {
			pool_remaps[t] = (uint16_t *)malloc(chunks[t].pool.count * sizeof(uint16_t));
			if (!pool_remaps[t]) {
				any_failed = true;
			} else {
				for (uint32_t k = 0; k < chunks[t].pool.count; k++) {
					const uint8_t *sp = chunks[t].pool.data.data + chunks[t].pool.offs[k];
					uint16_t sl = chunks[t].pool.lens[k];
					int32_t gid = pool_intern(&global_pool, sp, sl);
					if (gid < 0) { any_failed = true; break; }
					pool_remaps[t][k] = (uint16_t)gid;
				}
			}
		}
	}

	uint64_t pool_table_bytes = (uint64_t)global_pool.count * 2ULL + (uint64_t)global_pool.data.len;
	uint64_t total_payload_bytes = pool_table_bytes + (uint64_t)hdr_trim + total_tcid_bytes + total_str_bytes;
	if (any_failed || total_rows > 0x7FFFFFFFu || total_payload_bytes > 0xE0000000ULL) {
		for (uint32_t t = 0; t < active_chunks; t++) {
			free(pool_remaps[t]);
			bb_free(&chunks[t].rows);
			bb_free(&chunks[t].assts);
			bb_free(&chunks[t].strings);
			bb_free(&chunks[t].tcids);
			pool_free(&chunks[t].pool);
		}
		pool_free(&global_pool);
		munmap(m, fsize);
		return NULL;
	}

	uint64_t hdr_bytes = 56ULL;
	uint64_t rows_offset = hdr_bytes;
	uint64_t rows_bytes = total_rows * (uint64_t)sizeof(PackedSessionRow);
	uint64_t asst_offset = rows_offset + rows_bytes;
	uint64_t asst_bytes = total_assts * (uint64_t)sizeof(PackedAssistantData);
	uint64_t payload_offset = asst_offset + asst_bytes;
	uint64_t total_bytes = payload_offset + total_payload_bytes;

	uint8_t *out = (uint8_t *)anon_alloc((size_t)total_bytes);
	if (!out) {
		for (uint32_t t = 0; t < active_chunks; t++) {
			free(pool_remaps[t]);
			bb_free(&chunks[t].rows);
			bb_free(&chunks[t].assts);
			bb_free(&chunks[t].strings);
			bb_free(&chunks[t].tcids);
			pool_free(&chunks[t].pool);
		}
		pool_free(&global_pool);
		munmap(m, fsize);
		return NULL;
	}

	uint32_t magic = PIS2_MAGIC;
	uint32_t rc32 = (uint32_t)total_rows;
	uint32_t ac32 = (uint32_t)total_assts;
	uint32_t hdr_off32 = (uint32_t)pool_table_bytes;
	uint32_t hdr_len32 = (uint32_t)hdr_trim;
	uint32_t rows_off32 = (uint32_t)rows_offset;
	uint32_t asst_off32 = (uint32_t)asst_offset;
	uint32_t pay_off32 = (uint32_t)payload_offset;
	uint32_t pool_cnt32 = global_pool.count;
	uint32_t tcid_off32 = hdr_off32 + hdr_len32;
	uint32_t tcid_len32 = (uint32_t)total_tcid_bytes;
	uint64_t fsize64 = (uint64_t)fsize;
	memcpy(out + 0, &magic, 4);
	memcpy(out + 4, &rc32, 4);
	memcpy(out + 8, &ac32, 4);
	memcpy(out + 12, &file_flags, 4);
	memcpy(out + 16, &fsize64, 8);
	memcpy(out + 24, &hdr_off32, 4);
	memcpy(out + 28, &hdr_len32, 4);
	memcpy(out + 32, &rows_off32, 4);
	memcpy(out + 36, &asst_off32, 4);
	memcpy(out + 40, &pay_off32, 4);
	memcpy(out + 44, &pool_cnt32, 4);
	memcpy(out + 48, &tcid_off32, 4);
	memcpy(out + 52, &tcid_len32, 4);

	uint8_t *payload = out + payload_offset;
	uint32_t pcur = 0;
	for (uint32_t k = 0; k < global_pool.count; k++) {
		uint16_t sl = global_pool.lens[k];
		memcpy(payload + pcur, &sl, 2);
		pcur += 2;
		if (sl > 0) {
			memcpy(payload + pcur, global_pool.data.data + global_pool.offs[k], sl);
			pcur += sl;
		}
	}
	memcpy(payload + hdr_off32, base, hdr_trim);
	uint32_t tcid_cursor = 0;
	uint32_t str_cursor = tcid_off32 + tcid_len32;

	PackedSessionRow *out_rows = (PackedSessionRow *)(out + rows_offset);
	PackedAssistantData *out_assts = (PackedAssistantData *)(out + asst_offset);
	uint32_t row_base = 0;
	uint32_t asst_base = 0;

	for (uint32_t t = 0; t < active_chunks; t++) {
		FileChunkWork *c = &chunks[t];
		const uint16_t *remap = pool_remaps[t];
		PackedSessionRow *cr = (PackedSessionRow *)c->rows.data;
		for (uint32_t i = 0; i < c->row_count; i++) {
			PackedSessionRow r = cr[i];
			if (r.kind != ROW_KIND_FALLBACK) {
				r.id_off += str_cursor;
				if ((r.flags & ROW_FLAG_HAS_PARENT) && !(r.flags & ROW_FLAG_PARENT_IS_PREV)) {
					r.parent_off += str_cursor;
				}
				if (r.kind == ROW_KIND_TOOL_RESULT) {
					r.pool_id = remap[r.pool_id];
					r.aux_off += tcid_cursor; /* offset within tcid_blob */
				} else if (r.kind == ROW_KIND_CUSTOM || r.kind == ROW_KIND_CUSTOM_MSG) {
					r.pool_id = remap[r.pool_id];
				} else if (r.kind == ROW_KIND_COMPACTION && r.aux_len > 0) {
					r.aux_off += str_cursor;
				}
				if (r.ts_str_len > 0) r.ts_str_off += str_cursor;
			}
			out_rows[row_base + i] = r;
		}
		PackedAssistantData *ca = (PackedAssistantData *)c->assts.data;
		for (uint32_t i = 0; i < c->asst_count; i++) {
			PackedAssistantData a = ca[i];
			a.row_idx += row_base;
			if (a.api_id != POOL_NONE) a.api_id = remap[a.api_id];
			if (a.prov_id != POOL_NONE) a.prov_id = remap[a.prov_id];
			if (a.model_id != POOL_NONE) a.model_id = remap[a.model_id];
			if (a.stop_id != POOL_NONE) a.stop_id = remap[a.stop_id];
			out_assts[asst_base + i] = a;
		}
		if (c->tcids.len > 0) {
			memcpy(payload + tcid_off32 + tcid_cursor, c->tcids.data, c->tcids.len);
			tcid_cursor += (uint32_t)c->tcids.len;
		}
		if (c->strings.len > 0) {
			memcpy(payload + str_cursor, c->strings.data, c->strings.len);
			str_cursor += (uint32_t)c->strings.len;
		}
		row_base += c->row_count;
		asst_base += c->asst_count;
		free(pool_remaps[t]);
		bb_free(&c->rows);
		bb_free(&c->assts);
		bb_free(&c->strings);
		bb_free(&c->tcids);
		pool_free(&c->pool);
	}
	pool_free(&global_pool);

	munmap(m, fsize);
	*out_len = total_bytes;
	return out;
}
