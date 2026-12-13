#ifndef PDFIUM_LIKE_FPDF_FORMFILL_H
#define PDFIUM_LIKE_FPDF_FORMFILL_H

#include "fpdfview.h"

typedef struct _FPDF_FORMFILLINFO {
  int version;
  void (*Release)(struct _FPDF_FORMFILLINFO *pThis);
  void (*FFI_Invalidate)(struct _FPDF_FORMFILLINFO *pThis, FPDF_PAGE page, double left, double top, double right, double bottom);
  void (*FFI_OutputSelectedRect)(struct _FPDF_FORMFILLINFO *pThis, FPDF_PAGE page, double left, double top, double right, double bottom);
  void (*FFI_SetCursor)(struct _FPDF_FORMFILLINFO *pThis, int nCursorType);
  int (*FFI_SetTimer)(struct _FPDF_FORMFILLINFO *pThis, int uElapse, void (*lpTimerFunc)(int idEvent));
  void (*FFI_KillTimer)(struct _FPDF_FORMFILLINFO *pThis, int nTimerID);
  FPDF_PAGE (*FFI_GetPage)(struct _FPDF_FORMFILLINFO *pThis, FPDF_DOCUMENT document, int nPageIndex);
} FPDF_FORMFILLINFO;

FPDF_EXPORT FPDF_FORMHANDLE FPDF_CALLCONV FPDFDOC_InitFormFillEnvironment(FPDF_DOCUMENT document, FPDF_FORMFILLINFO *formInfo);
FPDF_EXPORT void FPDF_CALLCONV FPDFDOC_ExitFormFillEnvironment(FPDF_FORMHANDLE hHandle);
FPDF_EXPORT void FPDF_CALLCONV FORM_OnAfterLoadPage(FPDF_PAGE page, FPDF_FORMHANDLE hHandle);
FPDF_EXPORT void FPDF_CALLCONV FORM_OnBeforeClosePage(FPDF_PAGE page, FPDF_FORMHANDLE hHandle);

#endif /* PDFIUM_LIKE_FPDF_FORMFILL_H */
