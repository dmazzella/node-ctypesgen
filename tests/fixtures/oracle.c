#include "oracle.h"
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>

struct oracle_doc_t__ {
  int32_t pages;
};

struct oracle_page_t__ {
  int32_t index;
};

ORACLE_API int32_t oracle_global_counter = 100;
ORACLE_API int32_t oracle_extern_table[4] = { 11, 22, 33, 44 };

ORACLE_API OracleLayoutInfo oracle_layout_rect(void) {
  OracleLayoutInfo info = { sizeof(OracleRect), offsetof(OracleRect, left), offsetof(OracleRect, top), offsetof(OracleRect, bottom) };
  return info;
}

ORACLE_API OracleLayoutInfo oracle_layout_packed1(void) {
  OracleLayoutInfo info = { sizeof(OraclePacked1), offsetof(OraclePacked1, tag), offsetof(OraclePacked1, value), offsetof(OraclePacked1, flags) };
  return info;
}

ORACLE_API OracleLayoutInfo oracle_layout_packed2(void) {
  OracleLayoutInfo info = { sizeof(OraclePacked2), offsetof(OraclePacked2, tag), offsetof(OraclePacked2, value), offsetof(OraclePacked2, tail) };
  return info;
}

ORACLE_API OracleLayoutInfo oracle_layout_attr_packed(void) {
  OracleLayoutInfo info = { sizeof(OracleAttrPacked), offsetof(OracleAttrPacked, kind), offsetof(OracleAttrPacked, payload), 0 };
  return info;
}

ORACLE_API OracleLayoutInfo oracle_layout_aligned16(void) {
  OracleLayoutInfo info = { sizeof(OracleAligned16), offsetof(OracleAligned16, x), offsetof(OracleAligned16, y), _Alignof(OracleAligned16) };
  return info;
}

ORACLE_API OracleLayoutInfo oracle_layout_bitflags(void) {
  OracleLayoutInfo info = { sizeof(OracleBitFlags), 0, 0, 0 };
  return info;
}

ORACLE_API OracleLayoutInfo oracle_layout_tagged(void) {
  OracleLayoutInfo info = { sizeof(OracleTaggedValue), offsetof(OracleTaggedValue, tag), offsetof(OracleTaggedValue, as_i32), offsetof(OracleTaggedValue, as_f32) };
  return info;
}

ORACLE_API OracleLayoutInfo oracle_layout_node(void) {
  OracleLayoutInfo info = { sizeof(OracleNode), offsetof(OracleNode, value), offsetof(OracleNode, next), 0 };
  return info;
}

ORACLE_API OracleLayoutInfo oracle_layout_node_box(void) {
  OracleLayoutInfo info = { sizeof(OracleNodeBox), offsetof(OracleNodeBox, pair), offsetof(OracleNodeBox, count), sizeof(OracleNodePair) };
  return info;
}

ORACLE_API OracleLayoutInfo oracle_layout_writer(void) {
  OracleLayoutInfo info = { sizeof(OracleWriter), offsetof(OracleWriter, version), offsetof(OracleWriter, WriteBlock), 0 };
  return info;
}

ORACLE_API OracleLayoutInfo oracle_layout_grid(void) {
  OracleLayoutInfo info = { sizeof(OracleGrid), offsetof(OracleGrid, cells), offsetof(OracleGrid, label), 0 };
  return info;
}

ORACLE_API OracleLayoutInfo oracle_layout_flex(void) {
  OracleLayoutInfo info = { sizeof(OracleFlex), offsetof(OracleFlex, len), offsetof(OracleFlex, data), 0 };
  return info;
}

ORACLE_API OracleLayoutInfo oracle_layout_unnamed_holder(void) {
  OracleLayoutInfo info = { sizeof(OracleUnnamedHolder), offsetof(OracleUnnamedHolder, pair), offsetof(OracleUnnamedHolder, grid), 0 };
  return info;
}

ORACLE_API ORACLE_DOC oracle_doc_create(int32_t pages) {
  struct oracle_doc_t__ *doc = (struct oracle_doc_t__ *)malloc(sizeof(struct oracle_doc_t__));
  if (!doc) return NULL;
  doc->pages = pages;
  return doc;
}

ORACLE_API int32_t oracle_doc_page_count(ORACLE_DOC doc) {
  return doc ? doc->pages : -1;
}

ORACLE_API ORACLE_PAGE oracle_doc_load_page(ORACLE_DOC doc, int32_t index) {
  if (!doc || index < 0 || index >= doc->pages) return NULL;
  struct oracle_page_t__ *page = (struct oracle_page_t__ *)malloc(sizeof(struct oracle_page_t__));
  if (!page) return NULL;
  page->index = index;
  return page;
}

ORACLE_API int32_t oracle_page_index(ORACLE_PAGE page) {
  return page ? page->index : -1;
}

ORACLE_API void oracle_page_close(ORACLE_PAGE page) {
  free(page);
}

ORACLE_API void oracle_doc_close(ORACLE_DOC doc) {
  free(doc);
}

ORACLE_API float oracle_rect_area(OracleRect rect) {
  return (rect.right - rect.left) * (rect.bottom - rect.top);
}

ORACLE_API void oracle_rect_scale(OracleRect *rect, float factor) {
  if (!rect) return;
  rect->left *= factor;
  rect->top *= factor;
  rect->right *= factor;
  rect->bottom *= factor;
}

ORACLE_API uint32_t oracle_pack_bitflags(OracleBitFlags f) {
  return (uint32_t)f.mode | ((uint32_t)f.level << 4) | ((uint32_t)f.enabled << 8) | ((uint32_t)f.code << 9);
}

ORACLE_API OracleTaggedValue oracle_make_tagged_int(int32_t val) {
  OracleTaggedValue tv;
  tv.tag = 1;
  tv.as_i32 = val;
  return tv;
}

ORACLE_API OracleTaggedValue oracle_make_tagged_float(float val) {
  OracleTaggedValue tv;
  tv.tag = 2;
  tv.as_f32 = val;
  return tv;
}

ORACLE_API int32_t oracle_sum_list(const OracleNode *head) {
  int32_t total = 0;
  const OracleNode *cur = head;
  while (cur) {
    total += cur->value;
    cur = cur->next;
  }
  return total;
}

ORACLE_API int32_t oracle_invoke_writer(OracleWriter *writer, const char *text) {
  if (!writer || !writer->WriteBlock || !text) return -1;
  return writer->WriteBlock(writer, (const void *)text, (unsigned long)strlen(text));
}

ORACLE_API int32_t oracle_apply_fn(OracleTransformFn *fn, int32_t x) {
  return fn ? fn(x) : -1;
}

ORACLE_API int32_t oracle_grid_sum(const OracleGrid *grid) {
  if (!grid) return 0;
  int32_t sum = 0;
  for (int r = 0; r < 2; r++) {
    for (int c = 0; c < 3; c++) {
      sum += grid->cells[r][c];
    }
  }
  return sum;
}

ORACLE_API int32_t oracle_bump_counter(int32_t delta) {
  oracle_global_counter += delta;
  return oracle_global_counter;
}

ORACLE_API int32_t oracle_sum_varargs(int32_t count, ...) {
  va_list ap;
  va_start(ap, count);
  int32_t sum = 0;
  for (int32_t i = 0; i < count; i++) {
    sum += va_arg(ap, int32_t);
  }
  va_end(ap);
  return sum;
}
