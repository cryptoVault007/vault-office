#import <AppKit/AppKit.h>
#import <PDFKit/PDFKit.h>
#include <stdbool.h>

bool vault_print_pdf(NSWindow *window, const void *bytes, size_t length) {
    @autoreleasepool {
        if (!window || window.attachedSheet) return false;
        NSData *data = [NSData dataWithBytes:bytes length:length];
        PDFDocument *document = [[PDFDocument alloc] initWithData:data];
        if (!document.pageCount || !document.allowsPrinting) return false;
        NSPrintOperation *operation = [document printOperationForPrintInfo:NSPrintInfo.sharedPrintInfo
                                                               scalingMode:kPDFPrintPageScaleDownToFit
                                                                autoRotate:YES];
        if (!operation) return false;
        operation.showsPrintPanel = YES;
        [operation runOperationModalForWindow:window delegate:nil didRunSelector:NULL contextInfo:NULL];
        return true;
    }
}
