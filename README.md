# Converter Studio for Directus

Convert files that browsers and Directus cannot use, through [Converter Studio](https://converter.studio):

- **On upload:** iPhone photos (HEIC, HEIF) and camera RAW photos (CR2, NEF, ARW, DNG) become JPG, and
  videos browsers do not play (MOV, AVI, MKV, WMV, FLV, 3GP) become MP4, as soon as they are uploaded.
  Office documents to PDF and audio to MP3 can be turned on too. The file keeps its id, so every item
  that uses it shows the converted file, and Directus can make thumbnails and transformations of it.
- **In Flows:** the **Convert with Converter Studio** operation converts any file (or a public link) to
  any of 67 formats (JPG, PNG, WebP, AVIF, PDF, DOCX, MP4, WebM, MP3, WAV, EPUB, XLSX, CSV, SRT…) and
  saves the result in the File Library.

Nothing has to be installed on the server: no libheif, no FFmpeg, no LibreOffice. The work is done by
the Converter Studio API with your account's credits.

![The "Convert with Converter Studio" operation in a Flow](https://raw.githubusercontent.com/tariksucu/directus-extension-converter-studio/main/docs/operation.png)

## Requirements

- Directus 11 or 12, **self-hosted**. The extension reads and writes files with Directus's own
  services, so it is a non-sandboxed API extension: it cannot run on Directus Cloud, and the
  Marketplace offers it only when `MARKETPLACE_TRUST=all` is set. Any storage driver works (local,
  S3, Google Cloud Storage, Azure, Cloudinary, Supabase).
- A Converter Studio account and an API key: sign up at [converter.studio](https://converter.studio),
  then create a key on the [account page](https://converter.studio/account#api-keys). Free accounts
  get 25 credits a day; most photos and documents cost 1 credit; audio and video are priced by their length,
  and video also by its frame size. See [pricing](https://converter.studio/pricing).

## Installation

**Marketplace:** with `MARKETPLACE_TRUST=all` in the environment, open **Settings → Marketplace**,
search for "Converter Studio" and install it.

**npm** (a Directus project installed with npm):

```sh
npm install directus-extension-converter-studio
```

**Docker:** build an image with the extension, as Directus recommends:

```dockerfile
FROM node:26-alpine AS build
RUN npm install --global pnpm
WORKDIR /extension-build
RUN pnpm init && pnpm add directus-extension-converter-studio

FROM directus/directus:latest
COPY --from=build /extension-build/node_modules/directus-extension-converter-studio /directus/extensions/directus-extension-converter-studio
```

Then set the API key (below) and restart Directus.

## Configuration

Everything is set with environment variables (`.env`, Docker Compose or the process). Only the key is
required.

| Variable                            | Default                               | What it does                                                                                                                                                                                                                                       |
| ----------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONVERTER_STUDIO_API_KEY`          |                                       | Your API key (`cvs_live_…`). Without it, nothing is converted.                                                                                                                                                                                     |
| `CONVERTER_STUDIO_API_KEY_FILE`     |                                       | Or: a file that holds the key (Docker secrets).                                                                                                                                                                                                    |
| `CONVERTER_STUDIO_UPLOADS`          | `replace`                             | `replace`: the upload keeps its id and gets the converted contents. `copy`: the converted file is saved as a new file. `off`: only Flows convert.                                                                                                  |
| `CONVERTER_STUDIO_UPLOAD_RULES`     | `heic,raw,video`                      | Which uploads are converted: `heic` (HEIC/HEIF → JPG), `raw` (CR2, NEF, ARW, DNG → JPG), `video` (MOV, AVI, MKV, WMV, FLV, 3GP → MP4), `office` (DOC, DOCX, ODT, RTF, PPT, PPTX, ODP, XLS, XLSX, ODS → PDF), `audio` (WAV, AIFF, FLAC, WMA → MP3). |
| `CONVERTER_STUDIO_MAX_CREDITS`      | `20`                                  | A conversion that would cost more is not started, and costs nothing.                                                                                                                                                                               |
| `CONVERTER_STUDIO_KEEP_ORIGINALS`   | `true`                                | `replace`: save the original as a file of its own first.                                                                                                                                                                                           |
| `CONVERTER_STUDIO_ORIGINALS_FOLDER` | a "Converter Studio originals" folder | Folder id for the kept originals. Without it, the folder is made at the root of the File Library the first time.                                                                                                                                   |
| `CONVERTER_STUDIO_FOLDER`           | the upload's folder                   | `copy`: folder id for the converted files.                                                                                                                                                                                                         |
| `CONVERTER_STUDIO_RULE_OPTIONS`     |                                       | Converter Studio options per rule, as JSON, for example `json:{"video":{"height":"720"},"heic":{"longSide":"2560"}}`.                                                                                                                              |
| `CONVERTER_STUDIO_NOTIFY`           | `true`                                | Send the uploader a Directus notification when an upload could not be converted.                                                                                                                                                                   |
| `CONVERTER_STUDIO_TIMEOUT`          | `1800`                                | Seconds one upload conversion may take.                                                                                                                                                                                                            |
| `CONVERTER_STUDIO_CONCURRENCY`      | `2`                                   | Uploads converted at the same time.                                                                                                                                                                                                                |
| `CONVERTER_STUDIO_API_URL`          | `https://converter.studio/api`        | The API's address.                                                                                                                                                                                                                                 |

The rules' own options: photos are converted at high quality (`quality: high`), with the camera
details and location removed; videos at most 1080p (`height: 1080`, `quality: balanced`); audio at
192 kbit/s. The options each format takes are listed on [converter.studio/developers](https://converter.studio/developers).

### How uploads are converted

- Only **new uploads** (and files replaced by an upload) are converted, never the files already in the
  library: installing the extension spends no credits by itself. To convert existing files, use the
  Flow operation (for example in a manual Flow on the File Library).
- Formats browsers and Directus already handle (JPG, PNG, WebP, AVIF, GIF, MP4, WebM, PDF, MP3…) are
  left alone, and a converted file is never converted again.
- The conversion runs in the background right after the upload; a photo takes a few seconds, a video
  longer. Until then the original is shown.
- If a file cannot be converted, it stays as it was uploaded, the reason is logged, and the uploader
  gets a Directus notification. When the account is out of credits, automatic conversions pause until
  the credits renew; when the key does not work, for an hour. Busy or unreachable: tried again twice,
  two minutes apart.
- Uploads waiting to be converted are kept in a small table of Directus's own database,
  `converter_studio_uploads`, made the first time (one row a file, removed when its conversion ends).
  A restart of Directus loses none of them: they are converted once it is up again, and a conversion
  already under way at Converter Studio is picked up where it was, within about two minutes, never
  started or paid for a second time. Several Directus instances can share the database: each upload
  is converted by one of them, and the uploads of an instance that stops are taken over.
- The table is a plain database table, not a Directus collection, so it does not count towards the
  collections a Directus license allows; the Data Model lists it as not configured, and it can stay
  so. If the table cannot be made, uploads are converted as before, from memory only.

## The Flow operation

Add **Convert with Converter Studio** to a Flow:

| Option             | What it is                                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| File               | A Directus file id: `{{ $trigger.key }}` in a Flow on the `files.upload` event, `{{ $trigger.payload.image }}` for an item's image field… |
| Or a URL           | A public link to convert instead of a Directus file.                                                                                      |
| Convert to         | The target format (`jpg`, `webp`, `pdf`, `mp4`, `mp3`… any Converter Studio format id).                                                   |
| Result             | Save as a new file, or replace the file (same id; the original is kept first unless you turn that off).                                   |
| Folder             | Where the new file goes.                                                                                                                  |
| Credit limit       | A conversion that would cost more is not started (default: `CONVERTER_STUDIO_MAX_CREDITS`, else 20).                                      |
| Timeout            | Seconds to wait for the conversion (default 600).                                                                                         |
| Conversion options | Optional JSON, for example `{"quality": "high", "longSide": "1920"}` or `{"height": "720"}`.                                              |
| Permissions        | Full access (default), or the access of the user who started the Flow.                                                                    |

Files the operation saves do not fire the `files.upload` event (like Directus's own AI image
operation), so a Flow that runs on uploads cannot start itself again.

On success, `$last` is:

```json
{
  "file": "1f0c…",
  "original": null,
  "replaced": false,
  "name": "IMG_0001.jpg",
  "type": "image/jpeg",
  "size": 482113,
  "source": "6a2e…",
  "conversion": { "id": "Bx7…", "from": "heic", "to": "jpg", "credits": 1 }
}
```

On failure the Flow takes the reject path and `$last` is `{ "code": "…", "message": "…" }`. Codes
include `notConfigured`, `invalidOptions`, `sourceNotFound`, `alreadyTarget`, `overMaxCredits` (with
`credits` and `conversion`), `notEnoughCredits`, `dailyLimit`, `monthlyLimit`, `invalidApiKey`,
`fileTooLarge`, `unsupportedConversion`, `conversionFailed`, `timeout`, `network` and `storageFailed`.

## Privacy

The extension sends Converter Studio only the files it converts (with their names and sizes), and
nothing else about the project. The queue table holds, for each upload waiting to be converted, its
file id, name and uploader's user id, and the row is deleted when the conversion ends. Converter Studio deletes each upload once it is converted and each
result after six hours. The API key is read from the environment, sent only to the Converter Studio
API, and never logged or stored in the database. See the [privacy policy](https://converter.studio/privacy)
and [terms](https://converter.studio/terms).

## Development and releases

```sh
npm ci
npm test               # unit tests, no network
npm run typecheck
npm run build          # dist/app.js and dist/api.js
npm run validate       # the Directus extensions SDK's checks (after the build)
# The queue table in a real database too (SQLite; PostgreSQL with CONVERTER_STUDIO_TEST_PG_URL):
CONVERTER_STUDIO_TEST_DB_MODULES=/path/to/a/directus/project/node_modules npm test
```

Releases are published to npm by this repository's GitHub Actions workflow
(`.github/workflows/publish.yml`) when a version tag is pushed, with an
[npm provenance statement](https://docs.npmjs.com/generating-provenance-statements): the package
page on npm shows the commit and the workflow each version was built from.

## Support

Write to [support@converter.studio](mailto:support@converter.studio), or report a problem at
[github.com/tariksucu/directus-extension-converter-studio/issues](https://github.com/tariksucu/directus-extension-converter-studio/issues).

## License

MIT
