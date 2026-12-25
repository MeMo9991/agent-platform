export function appendTaskImages(existing: readonly File[], incoming: readonly File[]): File[] {
  const files = [...existing, ...incoming];
  if (files.length > 2 || files.some(file => file.size > 10 * 1024 * 1024))
    throw new Error('最多上传 2 张图片，每张不超过 10 MB');
  if (files.some(file => !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(file.type)))
    throw new Error('仅支持 PNG、JPEG、GIF、WebP 图片');
  return files;
}

export function encodeTaskImages(files: readonly File[]) {
  return Promise.all(appendTaskImages([], files).map(async file => ({ mimeType: file.type,
    data: await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    }) })));
}
