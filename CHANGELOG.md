# Changelog

## 1.0.1

- Uploads waiting to be converted survive a restart of Directus. They were kept only in the
  Directus process, so a restart (a deploy, a crash, a container moved) lost every upload not
  converted yet, and a conversion already running at Converter Studio went on and was charged
  while its result was never collected: the file stayed as uploaded. They are now kept in a small
  table of Directus's own database, `converter_studio_uploads`, made the first time the upload hook
  runs. After a restart they are converted, and a conversion already under way is picked up where
  it was (within about two minutes), never started or paid for again. The table is a plain table,
  not a Directus collection, so it does not count towards the collections a Directus license
  allows. If it cannot be made, uploads are converted from memory as before.
- Several Directus instances sharing one database convert each upload once: an instance holds an
  upload while it converts it and renews the hold; the uploads of an instance that stops are taken
  over when its hold runs out.
- A busy or unreachable API while a conversion ran made the retry upload the file again and pay
  for a second conversion. The retry now picks up the conversion already started.
- Conversions are started with an `Idempotency-Key`, in uploads and in the Flow operation: a
  request sent again after a lost answer gets the conversion it started, not a second one.
- A file deleted while waiting to be converted is not converted.
- Uploads already waiting when conversions pause (no credits left, or a key that does not work) are
  no longer sent to Converter Studio one by one to fail: they are left as uploaded, and their
  uploader is told once, as for uploads that come during the pause.
- README: free accounts get 25 credits a day (the npm page of 1.0.0 still said 13).

## 1.0.0

First release.

- Upload hook: HEIC/HEIF and camera RAW photos to JPG and videos to MP4 as they are uploaded
  (office documents to PDF and audio to MP3 when turned on); the file keeps its id and the original
  is kept in a "Converter Studio originals" folder, or the result is saved as a new file.
- Flow operation "Convert with Converter Studio": a Directus file or a public link to any of 67
  formats, as a new file or in place of the original, with coded failures for the reject path.
- Credit limit per file, a pause until the credits renew, retries when the API is busy, and a
  Directus notification to the uploader when an upload cannot be converted.
