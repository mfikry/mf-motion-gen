import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export function ensureTlsCert(fixturesDir) {
  fs.mkdirSync(fixturesDir, { recursive: true });
  const certPath = path.join(fixturesDir, "origin-cert.pem");
  const pfxPath = path.join(fixturesDir, "origin.pfx");
  if (fs.existsSync(certPath) && fs.existsSync(pfxPath)) {
    return { cert: fs.readFileSync(certPath, "utf8"), pfx: fs.readFileSync(pfxPath), passphrase: "poc", certPath, pfxPath };
  }

  const psScript = `
$ErrorActionPreference = 'Stop'
$rsa = [System.Security.Cryptography.RSA]::Create(2048)
$req = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
  'CN=poc-origin.test',
  $rsa,
  [System.Security.Cryptography.HashAlgorithmName]::SHA256,
  [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
)
$san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
$san.AddDnsName('poc-origin.test')
$san.AddDnsName('localhost')
$san.AddIpAddress([System.Net.IPAddress]::Parse('127.0.0.1'))
$req.CertificateExtensions.Add($san.Build())
$now = [DateTimeOffset]::UtcNow
$cert = $req.CreateSelfSigned($now.AddMinutes(-5), $now.AddDays(7))
$certBytes = $cert.RawData
$certB64 = [Convert]::ToBase64String($certBytes, [Base64FormattingOptions]::InsertLineBreaks)
$certPem = "-----BEGIN CERTIFICATE-----" + [Environment]::NewLine + $certB64 + [Environment]::NewLine + "-----END CERTIFICATE-----" + [Environment]::NewLine
$pfxBytes = $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, 'poc')
[System.IO.File]::WriteAllText('${certPath.replace(/'/g, "''")}', $certPem)
[System.IO.File]::WriteAllBytes('${pfxPath.replace(/'/g, "''")}', $pfxBytes)
`;
  execFileSync("powershell", ["-NoProfile", "-Command", psScript], { stdio: "pipe" });
  return { cert: fs.readFileSync(certPath, "utf8"), pfx: fs.readFileSync(pfxPath), passphrase: "poc", certPath, pfxPath };
}

export function ensureMp4Fixture(fixturesDir) {
  fs.mkdirSync(fixturesDir, { recursive: true });
  const mp4Path = path.join(fixturesDir, "sample-6s.mp4");
  if (fs.existsSync(mp4Path) && fs.statSync(mp4Path).size > 200_000) {
    return mp4Path;
  }
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=640x360:rate=30",
      "-t",
      "6",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-b:v",
      "3000k",
      "-maxrate",
      "3000k",
      "-bufsize",
      "3000k",
      "-g",
      "15",
      "-movflags",
      "+faststart",
      mp4Path,
    ],
    { stdio: "pipe" }
  );
  return mp4Path;
}

function pad4(buf) {
  const rem = buf.length % 4;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(4 - rem)]);
}

function sfntChecksum(buf) {
  const padded = pad4(buf);
  let sum = 0;
  for (let i = 0; i < padded.length; i += 4) {
    sum = (sum + padded.readUInt32BE(i)) >>> 0;
  }
  return sum;
}

/**
 * Generates a valid minimal TrueType (.ttf) font and its WOFF 1.0 wrapper
 * with distinct advanceWidth = 2400/1000 em for visible Chromium layout verification.
 */
export function ensureFontFixtures(fixturesDir) {
  fs.mkdirSync(fixturesDir, { recursive: true });
  const ttfPath = path.join(fixturesDir, "poc-wide.ttf");
  const woffPath = path.join(fixturesDir, "poc-wide.woff");

  // Two glyphs: glyph 0 = .notdef (empty, width 500), glyph 1 = ASCII 65..90 ('A'..'Z') wide block (advance 2400)
  const glyf0 = Buffer.alloc(0);
  // Simple rectangle glyph outline for glyph 1: xMin=0,yMin=0,xMax=2200,yMax=700
  const glyf1 = Buffer.from([
    0x00, 0x01, // numberOfContours = 1
    0x00, 0x00, // xMin = 0
    0x00, 0x00, // yMin = 0
    0x08, 0x98, // xMax = 2200
    0x02, 0xbc, // yMax = 700
    0x00, 0x03, // endPtsOfContours[0] = 3
    0x00, 0x00, // instructionLength = 0
    // flags: 4 on-curve points, x/y short vectors or positive
    0x01, 0x11, 0x21, 0x01, // p0=(0,0) on, p1=(+2200,0)? Use full 16-bit deltas cleanly:
  ]);
  // Reconstruct clean 16-bit contour deltas for 4 vertices: (0,0), (2200,0), (2200,700), (0,700)
  // flags: bit0=1 (onCurve), x-short=0, y-short=0, x-same=0, y-same=0 -> 0x01 for each
  const glyf1Exact = Buffer.alloc(14 + 4 + 8 + 8);
  glyf1Exact.writeInt16BE(1, 0);
  glyf1Exact.writeInt16BE(0, 2);
  glyf1Exact.writeInt16BE(0, 4);
  glyf1Exact.writeInt16BE(2200, 6);
  glyf1Exact.writeInt16BE(700, 8);
  glyf1Exact.writeUInt16BE(3, 10);
  glyf1Exact.writeUInt16BE(0, 12);
  glyf1Exact[14] = 0x01;
  glyf1Exact[15] = 0x01;
  glyf1Exact[16] = 0x01;
  glyf1Exact[17] = 0x01;
  // x deltas: 0, +2200, 0, -2200
  glyf1Exact.writeInt16BE(0, 18);
  glyf1Exact.writeInt16BE(2200, 20);
  glyf1Exact.writeInt16BE(0, 22);
  glyf1Exact.writeInt16BE(-2200, 24);
  // y deltas: 0, 0, +700, -700
  glyf1Exact.writeInt16BE(0, 26);
  glyf1Exact.writeInt16BE(0, 28);
  glyf1Exact.writeInt16BE(700, 30);
  glyf1Exact.writeInt16BE(-700, 32);

  const glyfPadded1 = pad4(glyf1Exact);
  const glyf = Buffer.concat([glyf0, glyfPadded1]);

  // loca (short format: offsets divided by 2)
  const loca = Buffer.alloc(6);
  loca.writeUInt16BE(0, 0);
  loca.writeUInt16BE(0, 2);
  loca.writeUInt16BE(glyfPadded1.length / 2, 4);

  // head (54 bytes)
  const head = Buffer.alloc(54);
  head.writeUInt32BE(0x00010000, 0); // version 1.0
  head.writeUInt32BE(0x00010000, 4); // fontRevision
  head.writeUInt32BE(0, 8); // checkSumAdjustment placeholder
  head.writeUInt32BE(0x5f0f3cf5, 12); // magicNumber
  head.writeUInt16BE(0x000b, 16); // flags
  head.writeUInt16BE(1000, 18); // unitsPerEm
  head.writeInt16BE(0, 36); // xMin
  head.writeInt16BE(0, 38); // yMin
  head.writeInt16BE(2200, 40); // xMax
  head.writeInt16BE(700, 42); // yMax
  head.writeUInt16BE(0, 44); // macStyle
  head.writeUInt16BE(8, 46); // lowestRecPPEM
  head.writeInt16BE(2, 48); // fontDirectionHint
  head.writeInt16BE(0, 50); // indexToLocFormat = 0 (short)
  head.writeInt16BE(0, 52); // glyphDataFormat = 0

  // hhea (36 bytes)
  const hhea = Buffer.alloc(36);
  hhea.writeUInt32BE(0x00010000, 0);
  hhea.writeInt16BE(800, 4); // ascender
  hhea.writeInt16BE(-200, 6); // descender
  hhea.writeInt16BE(0, 8); // lineGap
  hhea.writeUInt16BE(2400, 10); // advanceWidthMax
  hhea.writeInt16BE(0, 12); // minLeftSideBearing
  hhea.writeInt16BE(200, 14); // minRightSideBearing
  hhea.writeInt16BE(2200, 16); // xMaxExtent
  hhea.writeInt16BE(1, 18); // caretSlopeRise
  hhea.writeUInt16BE(2, 34); // numberOfHMetrics = 2

  // hmtx (8 bytes: 2 glyphs * (advanceWidth uint16, lsb int16))
  const hmtx = Buffer.alloc(8);
  hmtx.writeUInt16BE(500, 0);
  hmtx.writeInt16BE(0, 2);
  hmtx.writeUInt16BE(2400, 4);
  hmtx.writeInt16BE(0, 6);

  // maxp (32 bytes)
  const maxp = Buffer.alloc(32);
  maxp.writeUInt32BE(0x00010000, 0);
  maxp.writeUInt16BE(2, 4); // numGlyphs = 2
  maxp.writeUInt16BE(4, 6); // maxPoints
  maxp.writeUInt16BE(1, 8); // maxContours

  // OS/2 (78 bytes v1)
  const os2 = Buffer.alloc(78);
  os2.writeUInt16BE(1, 0); // version
  os2.writeInt16BE(2400, 2); // xAvgCharWidth
  os2.writeUInt16BE(400, 4); // usWeightClass
  os2.writeUInt16BE(5, 6); // usWidthClass
  os2.writeUInt16BE(0x0040, 62); // fsSelection = REGULAR
  os2.writeUInt16BE(0x0020, 64); // usFirstCharIndex
  os2.writeUInt16BE(0x007a, 66); // usLastCharIndex
  os2.writeInt16BE(800, 68); // sTypoAscender
  os2.writeInt16BE(-200, 70); // sTypoDescender
  os2.writeInt16BE(0, 72); // sTypoLineGap
  os2.writeUInt16BE(800, 74); // usWinAscent
  os2.writeUInt16BE(200, 76); // usWinDescent

  // cmap format 4 mapping U+0041..U+005A ('A'..'Z') & U+0061..U+007A ('a'..'z') -> glyph 1, U+0020 -> glyph 1
  // Simpler single segment U+0020..U+007E -> glyph 1 via idDelta: 0x0020 + idDelta = 1 => Wait: with range length >1, constant glyph 1 needs idRangeOffset OR single char 'M' (0x004D) + idDelta = 1 - 0x004D = -76! Let's map 'M' (0x004D) cleanly!
  // segCount = 2 (segment 'M'-'M', sentinel 0xFFFF-0xFFFF)
  const cmap = Buffer.alloc(4 + 8 + 16 + 2 * 4 * 2); // header + 1 encoding record + format 4 subtable (segCount=2)
  cmap.writeUInt16BE(0, 0); // version
  cmap.writeUInt16BE(1, 2); // numTables
  cmap.writeUInt16BE(3, 4); // platformID = Windows
  cmap.writeUInt16BE(1, 6); // encodingID = Unicode BMP
  cmap.writeUInt32BE(12, 8); // offset = 12
  const st = 12;
  const segCountX2 = 4;
  const subtableLen = 16 + segCountX2 * 4;
  cmap.writeUInt16BE(4, st); // format = 4
  cmap.writeUInt16BE(subtableLen, st + 2);
  cmap.writeUInt16BE(0, st + 4); // language
  cmap.writeUInt16BE(segCountX2, st + 6);
  cmap.writeUInt16BE(4, st + 8); // searchRange
  cmap.writeUInt16BE(1, st + 10); // entrySelector
  cmap.writeUInt16BE(0, st + 12); // rangeShift
  // endCount
  cmap.writeUInt16BE(0x004d, st + 14);
  cmap.writeUInt16BE(0xffff, st + 16);
  cmap.writeUInt16BE(0, st + 18); // reservedPad
  // startCount
  cmap.writeUInt16BE(0x004d, st + 20);
  cmap.writeUInt16BE(0xffff, st + 22);
  // idDelta
  cmap.writeInt16BE(1 - 0x004d, st + 24);
  cmap.writeInt16BE(1, st + 26);
  // idRangeOffset
  cmap.writeUInt16BE(0, st + 28);
  cmap.writeUInt16BE(0, st + 30);

  // name (minimal empty strings OK, add 1 English family string "PocWideFont")
  const strBytes = Buffer.from("PocWideFont", "utf16le").swap16();
  const name = Buffer.alloc(6 + 12 + strBytes.length);
  name.writeUInt16BE(0, 0); // format
  name.writeUInt16BE(1, 2); // count
  name.writeUInt16BE(18, 4); // stringOffset
  name.writeUInt16BE(3, 6); // platformID
  name.writeUInt16BE(1, 8); // encodingID
  name.writeUInt16BE(0x0409, 10); // languageID
  name.writeUInt16BE(1, 12); // nameID = Font Family
  name.writeUInt16BE(strBytes.length, 14);
  name.writeUInt16BE(0, 16);
  strBytes.copy(name, 18);

  // post (32 bytes v3.0)
  const post = Buffer.alloc(32);
  post.writeUInt32BE(0x00030000, 0);

  const tables = [
    ["OS/2", os2],
    ["cmap", cmap],
    ["glyf", glyf],
    ["head", head],
    ["hhea", hhea],
    ["hmtx", hmtx],
    ["loca", loca],
    ["maxp", maxp],
    ["name", name],
    ["post", post],
  ].sort((a, b) => (a[0] < b[0] ? -1 : 1));

  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let offset = headerSize;
  const sfntDir = Buffer.alloc(headerSize);
  sfntDir.writeUInt32BE(0x00010000, 0);
  sfntDir.writeUInt16BE(numTables, 4);
  sfntDir.writeUInt16BE(128, 6); // searchRange = 16 * 8
  sfntDir.writeUInt16BE(3, 8); // entrySelector = log2(8)
  sfntDir.writeUInt16BE(numTables * 16 - 128, 10);

  const paddedChunks = [];
  let headOffsetInFile = 0;
  tables.forEach(([tag, raw], idx) => {
    const padded = pad4(raw);
    const recOff = 12 + idx * 16;
    sfntDir.write(tag, recOff, 4, "ascii");
    sfntDir.writeUInt32BE(sfntChecksum(raw), recOff + 4);
    sfntDir.writeUInt32BE(offset, recOff + 8);
    sfntDir.writeUInt32BE(raw.length, recOff + 12);
    if (tag === "head") headOffsetInFile = offset;
    paddedChunks.push(padded);
    offset += padded.length;
  });

  const ttfBuf = Buffer.concat([sfntDir, ...paddedChunks]);
  const wholeSum = sfntChecksum(ttfBuf);
  const adjust = (0xb1b0afba - wholeSum) >>> 0;
  ttfBuf.writeUInt32BE(adjust, headOffsetInFile + 8);
  fs.writeFileSync(ttfPath, ttfBuf);

  // Build WOFF 1.0 wrapper (44-byte header + 20-byte table directory entries + compressed/raw tables)
  const woffDirSize = 44 + numTables * 20;
  let woffOffset = woffDirSize;
  const woffDir = Buffer.alloc(woffDirSize);
  const woffChunks = [];
  tables.forEach(([tag, raw], idx) => {
    const comp = zlib.deflateSync(raw);
    const stored = comp.length < raw.length ? comp : raw;
    const padded = pad4(stored);
    const recOff = 44 + idx * 20;
    woffDir.write(tag, recOff, 4, "ascii");
    woffDir.writeUInt32BE(woffOffset, recOff + 4);
    woffDir.writeUInt32BE(stored.length, recOff + 8);
    woffDir.writeUInt32BE(raw.length, recOff + 12);
    woffDir.writeUInt32BE(sfntChecksum(raw), recOff + 16);
    woffChunks.push(padded);
    woffOffset += padded.length;
  });
  woffDir.writeUInt32BE(0x774f4646, 0); // 'wOFF'
  woffDir.writeUInt32BE(0x00010000, 4); // flavor
  woffDir.writeUInt32BE(woffOffset, 8); // total length
  woffDir.writeUInt16BE(numTables, 12);
  woffDir.writeUInt16BE(0, 14);
  woffDir.writeUInt32BE(ttfBuf.length, 16); // totalSfntSize
  woffDir.writeUInt16BE(1, 20);
  woffDir.writeUInt16BE(0, 22);

  const woffBuf = Buffer.concat([woffDir, ...woffChunks]);
  fs.writeFileSync(woffPath, woffBuf);
  return { ttfPath, woffPath };
}
