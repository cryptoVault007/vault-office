//! Spell-check isolated words with the installed operating system dictionaries.
use serde::{Deserialize, Serialize};
#[cfg(any(windows, target_os = "linux", test))]
use serde_json::json;
use serde_json::Value;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase", tag = "op", deny_unknown_fields)]
enum Request {
    Languages,
    Spell { lang: String, words: Vec<String> },
    Suggest { lang: String, words: Vec<String> },
}

pub fn check(input: &[u8]) -> Result<Vec<u8>, String> {
    const INVALID: &str = "无效的拼写检查请求";
    if input.len() > 65536 {
        return Err(INVALID.into());
    }
    let request: Request = serde_json::from_slice(input).map_err(|_| INVALID)?;
    if let Request::Spell { lang, words } | Request::Suggest { lang, words } = &request {
        if !(2..=35).contains(&lang.len())
            || !lang
                .split(['-', '_'])
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric()))
            || !(1..=128).contains(&words.len())
            || matches!(request, Request::Suggest { .. }) && words.len() != 1
            || words.iter().any(|s| {
                s.is_empty()
                    || s.len() > 256
                    || s.chars().any(|c| c.is_control() || c.is_whitespace())
            })
        {
            return Err(INVALID.into());
        }
    }
    platform(&request)
        .and_then(|result| serde_json::to_vec(&result).ok())
        .ok_or_else(|| "系统拼写检查或对应的语言词典不可用".into())
}

#[cfg(windows)]
fn platform(request: &Request) -> Option<Value> {
    use windows::{
        core::{HSTRING, PWSTR},
        Win32::{
            Globalization::{ISpellCheckerFactory, SpellCheckerFactory},
            System::Com::{
                CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IEnumString,
                CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
            },
        },
    };
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }
    unsafe fn strings(list: IEnumString, limit: usize) -> Option<Value> {
        let mut values = Vec::new();
        while values.len() < limit {
            let mut item = [PWSTR::null()];
            let mut count = 0;
            list.Next(&mut item, Some(&mut count)).ok().ok()?;
            if count == 0 || item[0].is_null() {
                break;
            }
            let value = item[0].to_string();
            CoTaskMemFree(Some(item[0].0.cast()));
            values.push(value.ok()?);
        }
        Some(json!(values))
    }
    // The caller runs on a blocking worker. Release COM objects before uninitializing.
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok().ok()?;
        let _apartment = Apartment;
        let factory: ISpellCheckerFactory =
            CoCreateInstance(&SpellCheckerFactory, None, CLSCTX_INPROC_SERVER).ok()?;
        let (lang, words) = match request {
            Request::Languages => return strings(factory.SupportedLanguages().ok()?, 512),
            Request::Spell { lang, words } | Request::Suggest { lang, words } => (lang, words),
        };
        let checker = factory.CreateSpellChecker(&HSTRING::from(lang)).ok()?;
        if matches!(request, Request::Suggest { .. }) {
            return strings(checker.Suggest(&HSTRING::from(&words[0])).ok()?, 8);
        }
        let mut valid = Vec::with_capacity(words.len());
        for word in words {
            let errors = checker.Check(&HSTRING::from(word)).ok()?;
            let mut first = None;
            errors.Next(&mut first).ok().ok()?;
            valid.push(first.is_none());
        }
        Some(json!(valid))
    }
}

#[cfg(target_os = "macos")]
fn platform(request: &Request) -> Option<Value> {
    use std::ffi::{c_char, CStr};
    extern "C" {
        fn vault_proofing(data: *const u8, length: usize) -> *mut c_char;
    }
    let data = serde_json::to_vec(request).ok()?;
    unsafe {
        let text = vault_proofing(data.as_ptr(), data.len());
        if text.is_null() {
            return None;
        }
        let result = serde_json::from_slice(CStr::from_ptr(text).to_bytes()).ok();
        libc::free(text.cast());
        result
    }
}

#[cfg(target_os = "linux")]
fn platform(request: &Request) -> Option<Value> {
    use std::ffi::{c_char, c_void, CStr, CString};
    type Handle = *mut c_void;
    type Text = *const c_char;
    type List = *mut *mut c_char;
    type Callback = unsafe extern "C" fn(Text, Text, Text, Text, Handle);
    unsafe extern "C" fn language(tag: Text, _: Text, _: Text, _: Text, out: Handle) {
        if !tag.is_null() {
            let languages = &mut *out.cast::<Vec<String>>();
            languages.push(CStr::from_ptr(tag).to_string_lossy().into_owned());
        }
    }
    // Load Enchant only for proofing. Missing libraries/dictionaries must not block opening Word.
    unsafe {
        let lib = libloading::Library::new("libenchant-2.so.2").ok()?;
        let init = lib
            .get::<unsafe extern "C" fn() -> Handle>(b"enchant_broker_init")
            .ok()?;
        let free = lib
            .get::<unsafe extern "C" fn(Handle)>(b"enchant_broker_free")
            .ok()?;
        let list = lib
            .get::<unsafe extern "C" fn(Handle, Callback, Handle)>(b"enchant_broker_list_dicts")
            .ok()?;
        let open = lib
            .get::<unsafe extern "C" fn(Handle, Text) -> Handle>(b"enchant_broker_request_dict")
            .ok()?;
        let close = lib
            .get::<unsafe extern "C" fn(Handle, Handle)>(b"enchant_broker_free_dict")
            .ok()?;
        let spell = lib
            .get::<unsafe extern "C" fn(Handle, Text, isize) -> i32>(b"enchant_dict_check")
            .ok()?;
        let suggest = lib
            .get::<unsafe extern "C" fn(Handle, Text, isize, *mut usize) -> List>(
                b"enchant_dict_suggest",
            )
            .ok()?;
        let release = lib
            .get::<unsafe extern "C" fn(Handle, List)>(b"enchant_dict_free_string_list")
            .ok()?;
        let broker = init();
        if broker.is_null() {
            return None;
        }
        let (lang, words) = match request {
            Request::Languages => {
                let mut languages = Vec::<String>::new();
                list(
                    broker,
                    language,
                    (&mut languages as *mut Vec<String>).cast(),
                );
                free(broker);
                return Some(json!(languages));
            }
            Request::Spell { lang, words } | Request::Suggest { lang, words } => (lang, words),
        };
        let dict = open(broker, CString::new(lang.as_str()).unwrap().as_ptr());
        let result = if dict.is_null() {
            None
        } else if matches!(request, Request::Suggest { .. }) {
            let mut count = 0;
            let word = CString::new(words[0].as_str()).unwrap();
            let values = suggest(dict, word.as_ptr(), -1, &mut count);
            let mut guesses = Vec::new();
            if !values.is_null() {
                for i in 0..count.min(8) {
                    guesses.push(
                        CStr::from_ptr(*values.add(i))
                            .to_string_lossy()
                            .into_owned(),
                    );
                }
                release(dict, values);
            }
            Some(json!(guesses))
        } else {
            let valid = words
                .iter()
                .map(|word| {
                    let word = CString::new(word.as_str()).unwrap();
                    let status = spell(dict, word.as_ptr(), -1);
                    (status >= 0).then_some(status == 0)
                })
                .collect::<Option<Vec<_>>>();
            valid.map(|values| json!(values))
        };
        if !dict.is_null() {
            close(broker, dict);
        }
        free(broker);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_batches_and_paths_before_touching_the_provider() {
        for data in [
            json!({"op": "spell", "lang": "../en", "words": ["word"]}),
            json!({"op": "spell", "lang": "en-US", "words": ["two words"]}),
            json!({"op": "spell", "lang": "en-US", "words": ["bad\0word"]}),
            json!({"op": "spell", "lang": "en-US", "words": vec!["word";129]}),
            json!({"op": "suggest", "lang": "en-US", "words": []}),
            json!({"op": "suggest", "lang": "en-US", "words": ["one", "two"]}),
            json!({"op": "add", "lang": "en-US", "words": ["word"]}),
        ] {
            assert_eq!(
                check(data.to_string().as_bytes()).unwrap_err(),
                "无效的拼写检查请求"
            );
        }
    }

    #[cfg(not(target_os = "macos"))] // AppKit requires a running main event loop.
    #[test]
    #[ignore = "requires an installed system dictionary"]
    fn installed_dictionary_checks_and_suggests() {
        fn query(value: Value) -> Value {
            serde_json::from_slice(&check(value.to_string().as_bytes()).unwrap()).unwrap()
        }
        let languages = query(json!({"op": "languages"}));
        let languages = languages.as_array().unwrap();
        let english = languages.iter().find(|v| {
            matches!(
                v.as_str(),
                Some("en-US" | "en_US" | "en" | "en-GB" | "en_GB")
            )
        });
        let lang = english
            .or(languages.first())
            .expect("no dictionary installed");
        let result = query(json!({"op":"spell", "lang":lang, "words":["document", "documnt"]}));
        let suggestions = query(json!({"op":"suggest", "lang":lang, "words":["documnt"]}));
        assert_eq!(result.as_array().unwrap().len(), 2);
        assert!(result.as_array().unwrap().iter().all(Value::is_boolean));
        assert!(suggestions.as_array().unwrap().iter().all(Value::is_string));
        if english.is_some() {
            assert_eq!(result, json!([true, false]));
            assert!(suggestions.as_array().unwrap().contains(&json!("document")));
        }
    }
}
