// 聞いているだけで、他の拡張機能が chrome.downloads.download に渡した名前は捨てられる
chrome.downloads.onDeterminingFilename.addListener(() => {});
