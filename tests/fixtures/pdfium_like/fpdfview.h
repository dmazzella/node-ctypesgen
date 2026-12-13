#ifndef PDFIUM_LIKE_FPDFVIEW_H
#define PDFIUM_LIKE_FPDFVIEW_H

#include <stddef.h>
#include <stdint.h>

#if defined(_WIN32)
#define FPDF_CALLCONV __stdcall
#else
#define FPDF_CALLCONV
#endif

#define FPDF_EXPORT

typedef int FPDF_BOOL;
typedef unsigned long FPDF_DWORD;
typedef unsigned short FPDF_WCHAR;
typedef const char *FPDF_BYTESTRING;
typedef const unsigned short *FPDF_WIDESTRING;
typedef const char *FPDF_STRING;

/* Opaque handle types (exact PDFium pattern) */
typedef struct fpdf_document_t__ *FPDF_DOCUMENT;
typedef struct fpdf_page_t__ *FPDF_PAGE;
typedef struct fpdf_bitmap_t__ *FPDF_BITMAP;
typedef struct fpdf_textpage_t__ *FPDF_TEXTPAGE;
typedef struct fpdf_form_handle_t__ *FPDF_FORMHANDLE;
typedef struct fpdf_annotation_t__ *FPDF_ANNOTATION;
typedef struct fpdf_pageobject_t__ *FPDF_PAGEOBJECT;

/* Render flags & error codes */
#define FPDF_ANNOT 0x01
#define FPDF_LCD_TEXT 0x02
#define FPDF_NO_NATIVETEXT 0x04
#define FPDF_GRAYSCALE 0x08
#define FPDF_PRINTING 0x800
#define FPDF_REVERSE_BYTE_ORDER 0x10

#define FPDF_ERR_SUCCESS 0
#define FPDF_ERR_UNKNOWN 1
#define FPDF_ERR_FILE 2
#define FPDF_ERR_FORMAT 3
#define FPDF_ERR_PASSWORD 4
#define FPDF_ERR_SECURITY 5
#define FPDF_ERR_PAGE 6

/* Bitmap formats */
#define FPDFBitmap_Unknown 0
#define FPDFBitmap_Gray 1
#define FPDFBitmap_BGR 2
#define FPDFBitmap_BGRx 3
#define FPDFBitmap_BGRA 4

typedef struct _FS_MATRIX_ {
  float a;
  float b;
  float c;
  float d;
  float e;
  float f;
} FS_MATRIX;

typedef struct _FS_RECTF_ {
  float left;
  float top;
  float right;
  float bottom;
} FS_RECTF;

typedef struct _FS_SIZEF_ {
  float width;
  float height;
} FS_SIZEF;

typedef struct FPDF_LIBRARY_CONFIG_ {
  int version;
  const char **m_pUserFontPaths;
  void *m_pIsolate;
  unsigned int m_v8EmbedderSlot;
  void *m_pPlatform;
  int m_RendererType;
} FPDF_LIBRARY_CONFIG;

typedef struct {
  unsigned long m_FileLen;
  int (*m_GetBlock)(void *param, unsigned long position, unsigned char *pBuf, unsigned long size);
  void *m_Param;
} FPDF_FILEACCESS;

/** Initialize the PDFium library. */
FPDF_EXPORT void FPDF_CALLCONV FPDF_InitLibrary(void);

/** Initialize the PDFium library with custom configuration. */
FPDF_EXPORT void FPDF_CALLCONV FPDF_InitLibraryWithConfig(const FPDF_LIBRARY_CONFIG *config);

/** Release all resources allocated by the PDFium library. */
FPDF_EXPORT void FPDF_CALLCONV FPDF_DestroyLibrary(void);

/**
 * Open and load a PDF document from a file path.
 * @param file_path Path to the PDF file (UTF-8 encoded).
 * @param password Optional password to unlock encrypted documents.
 * @return A handle to the loaded document, or NULL on failure.
 */
FPDF_EXPORT FPDF_DOCUMENT FPDF_CALLCONV FPDF_LoadDocument(FPDF_STRING file_path, FPDF_BYTESTRING password);

/** Load a PDF document from an in-memory buffer. */
FPDF_EXPORT FPDF_DOCUMENT FPDF_CALLCONV FPDF_LoadMemDocument64(const void *data_buf, size_t size, FPDF_BYTESTRING password);

/** Load a PDF document via custom streaming callbacks. */
FPDF_EXPORT FPDF_DOCUMENT FPDF_CALLCONV FPDF_LoadCustomDocument(FPDF_FILEACCESS *pFileAccess, FPDF_BYTESTRING password);

FPDF_EXPORT unsigned long FPDF_CALLCONV FPDF_GetLastError(void);
FPDF_EXPORT int FPDF_CALLCONV FPDF_GetPageCount(FPDF_DOCUMENT document);
FPDF_EXPORT FPDF_PAGE FPDF_CALLCONV FPDF_LoadPage(FPDF_DOCUMENT document, int page_index);
FPDF_EXPORT double FPDF_CALLCONV FPDF_GetPageWidth(FPDF_PAGE page);
FPDF_EXPORT double FPDF_CALLCONV FPDF_GetPageHeight(FPDF_PAGE page);
FPDF_EXPORT FPDF_BOOL FPDF_CALLCONV FPDF_GetPageSizeByIndexF(FPDF_DOCUMENT document, int page_index, FS_SIZEF *size);
FPDF_EXPORT FPDF_BITMAP FPDF_CALLCONV FPDFBitmap_CreateEx(int width, int height, int format, void *first_scan, int stride);
FPDF_EXPORT void FPDF_CALLCONV FPDFBitmap_FillRect(FPDF_BITMAP bitmap, int left, int top, int width, int height, FPDF_DWORD color);
FPDF_EXPORT void *FPDF_CALLCONV FPDFBitmap_GetBuffer(FPDF_BITMAP bitmap);
FPDF_EXPORT int FPDF_CALLCONV FPDFBitmap_GetStride(FPDF_BITMAP bitmap);
FPDF_EXPORT void FPDF_CALLCONV FPDFBitmap_Destroy(FPDF_BITMAP bitmap);
FPDF_EXPORT void FPDF_CALLCONV FPDF_RenderPageBitmapWithMatrix(FPDF_BITMAP bitmap, FPDF_PAGE page, const FS_MATRIX *matrix, const FS_RECTF *clipping, int flags);
FPDF_EXPORT void FPDF_CALLCONV FPDF_ClosePage(FPDF_PAGE page);
FPDF_EXPORT void FPDF_CALLCONV FPDF_CloseDocument(FPDF_DOCUMENT document);

#ifdef PDF_ENABLE_XFA
FPDF_EXPORT FPDF_BOOL FPDF_CALLCONV FPDF_LoadXFA(FPDF_DOCUMENT document);
#endif

/* Internal helper symbol (should be excluded via symbolRules) */
void _fpdf_internal_debug_hook(int level);

#endif /* PDFIUM_LIKE_FPDFVIEW_H */
