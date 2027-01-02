use super::*;

#[test]
fn exact_wav_length_and_format() {
    let mut b = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80>\0\0\0}\0\0\x02\0\x10\0data\0\0\0\0".to_vec();
    for n in [0, 1, 2, 32_000, MAX - 44, MAX - 42] {
        b.resize(44 + n, 0);
        b[4..8].copy_from_slice(&((n + 36) as u32).to_le_bytes());
        b[40..44].copy_from_slice(&(n as u32).to_le_bytes());
        assert_eq!(wav(&b), matches!(n, 2 | 32_000 | 9_600_000));
    }
    b.truncate(46);
    b[4..8].copy_from_slice(&38u32.to_le_bytes());
    b[40..44].copy_from_slice(&2u32.to_le_bytes());
    for i in 0..44 {
        b[i] ^= 1;
        assert!(!wav(&b), "header byte {i}");
        b[i] ^= 1;
    }
}

#[test]
fn speech_only() {
    assert_eq!(clean(" \n [BLANK_AUDIO] (music) <|endoftext|> "), "");
    assert_eq!(clean(" 你好，Blue sky.\n[MUSIC]  Next line."), "你好，Blue sky. Next line.");
}

#[tokio::test]
async fn spawn_failure_leaves_nothing() {
    let root = tempfile::tempdir().unwrap();
    let (_cancel, mut stop) = watch::channel(false);
    assert!(
        transcribe(root.path(), Bytes::from_static(&[1; 46]), &mut stop, TIME_LIMIT)
            .await
            .is_err()
    );
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
}

#[tokio::test]
async fn timeout_reaps_the_child_and_deletes_its_input() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let exe = root.path().join(PROGRAM);
    std::fs::write(&exe, "#!/bin/sh\nexec /bin/sleep 15\n").unwrap();
    std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
    let (_cancel, mut stop) = watch::channel(false);
    let result = transcribe(root.path(), Bytes::from_static(&[1; 46]), &mut stop, Duration::from_millis(50)).await;
    assert!(result.unwrap_err().contains("too long"));
    assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
}
