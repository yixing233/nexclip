//! 内容哈希:SHA-256 十六进制小写(与 C# Convert.ToHexStringLower 一致)。

use sha2::{Digest, Sha256};

/// SHA-256 十六进制小写。
pub fn hash_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// 文本内容哈希。身份只取可见文本,富文本 HTML 作为随行属性保存,
/// 使同一段文字的纯文本版与富文本版归并为同一条记录。
pub fn hash_text(text: &str, _html: Option<&str>) -> String {
    hash_bytes(text.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_lowercase_hex() {
        // 已知向量:sha256("hello") = 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824
        assert_eq!(
            hash_bytes(b"hello"),
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
    }

    #[test]
    fn hash_text_ignores_html() {
        let plain = hash_text("hello", None);
        assert_eq!(plain, hash_text("hello", Some("")));
        assert_eq!(plain, hash_text("hello", Some("<b>hello</b>")));
        assert_eq!(plain, hash_bytes(b"hello"));
        assert_ne!(plain, hash_text("hello!", None));
    }
}
