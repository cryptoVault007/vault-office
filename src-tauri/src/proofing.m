#import <AppKit/AppKit.h>
#import <dispatch/dispatch.h>
#include <string.h>

char *vault_proofing(const void *bytes, size_t length) {
    __block char *result = NULL;
    void (^check)(void) = ^{
        @autoreleasepool {
            NSData *data = [NSData dataWithBytes:bytes length:length];
            NSDictionary *request = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
            NSSpellChecker *checker = [NSSpellChecker sharedSpellChecker];
            NSString *lang = request[@"lang"];
            NSArray *values = checker.availableLanguages;
            if (lang) {
                if (![values containsObject:lang]) return;
                NSArray<NSString *> *words = request[@"words"];
                NSInteger tag = [NSSpellChecker uniqueSpellDocumentTag];
                if ([request[@"op"] isEqualToString:@"suggest"]) {
                    NSString *word = words.firstObject;
                    values = [checker guessesForWordRange:NSMakeRange(0, word.length)
                                                 inString:word language:lang inSpellDocumentWithTag:tag] ?: @[];
                    if (values.count > 8) values = [values subarrayWithRange:NSMakeRange(0, 8)];
                } else {
                    NSMutableArray *valid = [NSMutableArray array];
                    for (NSString *word in words) {
                        NSRange error = [checker checkSpellingOfString:word startingAt:0 language:lang
                                                                 wrap:NO inSpellDocumentWithTag:tag wordCount:NULL];
                        [valid addObject:@(error.location == NSNotFound)];
                    }
                    values = valid;
                }
                [checker closeSpellDocumentWithTag:tag];
            }
            NSData *json = [NSJSONSerialization dataWithJSONObject:values options:0 error:nil];
            if (json) result = strndup(json.bytes, json.length);
        }
    };
    if ([NSThread isMainThread]) check();
    else dispatch_sync(dispatch_get_main_queue(), check);
    return result;
}
