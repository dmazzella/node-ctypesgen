#ifndef ORACLE_H
#define ORACLE_H

#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>

#if defined(_WIN32)
#define ORACLE_API __declspec(dllexport)
#else
#define ORACLE_API
#endif

#define ORACLE_MAGIC 0x4F524143u
#define ORACLE_FLAG_A (1u << 0)
#define ORACLE_FLAG_B (1u << 3)
#define ORACLE_FLAGS_ALL (ORACLE_FLAG_A | ORACLE_FLAG_B)
#define ORACLE_VERSION_STR "1.0.0"

/** Opaque document handle (PDFium FPDF_DOCUMENT pattern). */
typedef struct oracle_doc_t__ *ORACLE_DOC;

/** Opaque page handle (distinct nominal handle from ORACLE_DOC). */
typedef struct oracle_page_t__ *ORACLE_PAGE;

typedef enum {
  ORACLE_OK = 0,
  ORACLE_ERR_INVALID = -1,
  ORACLE_ERR_NOMEM = -2
} OracleStatus;

/** Standard aligned struct. */
typedef struct {
  float left;
  float top;
  float right;
  float bottom;
} OracleRect;

#pragma pack(push, 1)
typedef struct {
  uint8_t tag;
  uint32_t value;
  uint16_t flags;
} OraclePacked1;
#pragma pack(pop)

#pragma pack(push, 2)
typedef struct {
  uint8_t tag;
  uint32_t value;
  uint8_t tail;
} OraclePacked2;
#pragma pack(pop)

typedef struct __attribute__((packed)) {
  uint8_t kind;
  uint64_t payload;
} OracleAttrPacked;

typedef struct __attribute__((aligned(16))) {
  int32_t x;
  int32_t y;
} OracleAligned16;

typedef struct {
  uint32_t mode : 4;
  uint32_t level : 4;
  uint32_t enabled : 1;
  uint32_t code : 7;
} OracleBitFlags;

typedef struct {
  int32_t tag;
  union {
    int32_t as_i32;
    float as_f32;
  };
} OracleTaggedValue;

typedef struct OracleNode_s {
  int32_t value;
  struct OracleNode_s *next;
} OracleNode;

/* Cyclic struct -> typedef -> ARRAY typedef -> embedding struct */
typedef OracleNode OracleNodePair[2];
typedef struct {
  OracleNodePair pair;
  int32_t count;
} OracleNodeBox;

/** Callback struct (PDFium FPDF_FILEWRITE pattern). */
typedef struct _OracleWriter {
  int32_t version;
  int32_t (*WriteBlock)(struct _OracleWriter *pThis, const void *pData, unsigned long size);
} OracleWriter;

/** Non-pointer function typedef (OpenSSL / PKCS#11 / POSIX pattern). */
typedef int32_t OracleTransformFn(int32_t x);

/** Flexible array member struct (must have sizeof == 4, NOT 16!). */
typedef struct {
  uint32_t len;
  uint8_t data[];
} OracleFlex;

/** Named fields with inline unnamed structs (Clang 16+/21 unnamed struct pattern). */
typedef struct {
  struct {
    int32_t a;
    int32_t b;
  } pair;
  struct {
    int32_t v;
  } grid[2][2];
} OracleUnnamedHolder;

typedef struct {
  int32_t cells[2][3];
  char label[16];
} OracleGrid;

typedef struct {
  size_t size;
  size_t off0;
  size_t off1;
  size_t off2;
} OracleLayoutInfo;

/** Exported global variable tested via in_dll(). */
ORACLE_API extern int32_t oracle_global_counter;

/** Exported incomplete array global (must bind address directly, NOT deref as pointer!). */
ORACLE_API extern int32_t oracle_extern_table[];

/* Layout oracles */
ORACLE_API OracleLayoutInfo oracle_layout_rect(void);
ORACLE_API OracleLayoutInfo oracle_layout_packed1(void);
ORACLE_API OracleLayoutInfo oracle_layout_packed2(void);
ORACLE_API OracleLayoutInfo oracle_layout_attr_packed(void);
ORACLE_API OracleLayoutInfo oracle_layout_aligned16(void);
ORACLE_API OracleLayoutInfo oracle_layout_bitflags(void);
ORACLE_API OracleLayoutInfo oracle_layout_tagged(void);
ORACLE_API OracleLayoutInfo oracle_layout_node(void);
ORACLE_API OracleLayoutInfo oracle_layout_node_box(void);
ORACLE_API OracleLayoutInfo oracle_layout_writer(void);
ORACLE_API OracleLayoutInfo oracle_layout_grid(void);
ORACLE_API OracleLayoutInfo oracle_layout_flex(void);
ORACLE_API OracleLayoutInfo oracle_layout_unnamed_holder(void);

/* Opaque handle API */
/**
 * Create a new document handle with an initial page count.
 * @param pages Initial page count.
 * @return Opaque document handle or NULL.
 */
ORACLE_API ORACLE_DOC oracle_doc_create(int32_t pages);
ORACLE_API int32_t oracle_doc_page_count(ORACLE_DOC doc);
ORACLE_API ORACLE_PAGE oracle_doc_load_page(ORACLE_DOC doc, int32_t index);
ORACLE_API int32_t oracle_page_index(ORACLE_PAGE page);
ORACLE_API void oracle_page_close(ORACLE_PAGE page);
ORACLE_API void oracle_doc_close(ORACLE_DOC doc);

/* Struct by value & by pointer */
ORACLE_API float oracle_rect_area(OracleRect rect);
ORACLE_API void oracle_rect_scale(OracleRect *rect, float factor);
ORACLE_API uint32_t oracle_pack_bitflags(OracleBitFlags f);
ORACLE_API OracleTaggedValue oracle_make_tagged_int(int32_t val);
ORACLE_API OracleTaggedValue oracle_make_tagged_float(float val);

/* Cyclic struct traversal */
ORACLE_API int32_t oracle_sum_list(const OracleNode *head);

/* Callback inside struct & non-pointer function typedef parameter */
ORACLE_API int32_t oracle_invoke_writer(OracleWriter *writer, const char *text);
ORACLE_API int32_t oracle_apply_fn(OracleTransformFn *fn, int32_t x);

/* 2D array & char array */
ORACLE_API int32_t oracle_grid_sum(const OracleGrid *grid);

/* Global counter helper */
ORACLE_API int32_t oracle_bump_counter(int32_t delta);

/* Variadic function */
ORACLE_API int32_t oracle_sum_varargs(int32_t count, ...);

/* Optional symbol intentionally NOT exported by oracle.c */
ORACLE_API int32_t oracle_optional_missing(int32_t x);

/* Internal symbol filtered out via symbolRules */
ORACLE_API void _oracle_internal_hidden(void);

#endif /* ORACLE_H */
