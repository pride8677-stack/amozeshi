import { Client, Databases, ID, Query } from 'node-appwrite';
import { GoogleGenerativeAI } from '@google/generative-ai';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegStatic from 'ffmpeg-static';
import { existsSync } from 'fs';
import { readFileSync, writeFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import XLSX from 'xlsx';
import { PDFParse } from 'pdf-parse';
import mammoth from 'mammoth';
import axios from 'axios';
import FormData from 'form-data';
import { HarmCategory, HarmBlockThreshold } from '@google/generative-ai';
import { log } from 'console';

// Set FFmpeg path and verify
if (ffmpegStatic) {
  ffmpeg.setFfmpegPath(ffmpegStatic);
} else {
  console.error('FFmpeg binary not found in ffmpeg-static');
}

// Appwrite Client
const client = new Client()
  .setEndpoint(process.env.APPWRITE_ENDPOINT)
  .setProject(process.env.APPWRITE_PROJECT_ID)
  .setKey(process.env.APPWRITE_API_KEY);

const db = new Databases(client);
const DB_ID = process.env.DB_ID;
const USERS_COLLECTION = process.env.USERS_COLLECTION;
const SESSIONS_COLLECTION = process.env.SESSIONS_COLLECTION;
const CHATS_COLLECTION = process.env.CHATS_COLLECTION;
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const MODEL = process.env.MODEL;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const VISION_GENERATOR_API_KEY = process.env.VISION_GENERATOR_API_KEY;
const VISION_GENERATOR_URL = process.env.VISION_GENERATOR_URL;
const IMAGE_GENERATOR_URL = process.env.IMAGE_GENERATOR_URL;
const IMAGE_GENERATOR_API_KEY = process.env.IMAGE_GENERATOR_API_KEY;
// Gemini Client
const genAI = new GoogleGenerativeAI(process.env.GOOGLE_API_KEY);

// Function: upsertUser
async function upsertUser(telegramId, error) {
  try {
    let u = await db.listDocuments(DB_ID, USERS_COLLECTION, [
      Query.equal('telegramId', telegramId),
    ]);
    if (u.total > 0) return u.documents[0];

    // Create if not exists
    const doc = await db.createDocument(DB_ID, USERS_COLLECTION, ID.unique(), {
      telegramId,
      usageCount: 0,
    });
    return doc;
  } catch (e) {
    error(`upsertUser error: ${e.message}`);
    return null;
  }
}

// Function: createSession
async function createSession(uid, log, error) {
  try {
    const doc = await db.createDocument(
      DB_ID,
      SESSIONS_COLLECTION,
      ID.unique(),
      {
        userId: uid,
        active: true,
      }
    );
    log(`Created session ${doc.$id} for user ${uid}`);
    return doc;
  } catch (e) {
    error(`createSession error: ${e.message}`);
    return null;
  }
}

// Function: getActive
async function getActive(uid, log, error) {
  // ADD: log param
  try {
    const s = await db.listDocuments(DB_ID, SESSIONS_COLLECTION, [
      Query.equal('userId', uid),
      Query.equal('active', true),
    ]);
    if (s.total > 0) return s.documents[0];

    return await createSession(uid, log, error); // PASS: log, error
  } catch (e) {
    error(`getActive error: ${e.message}`); // Now error is always a function
    return null;
  }
}

// Function: finishSessions
async function finishSessions(uid, log, error) {
  try {
    const s = await db.listDocuments(DB_ID, SESSIONS_COLLECTION, [
      Query.equal('userId', uid),
      Query.equal('active', true),
    ]);
    for (const doc of s.documents) {
      await db.updateDocument(DB_ID, SESSIONS_COLLECTION, doc.$id, {
        active: false,
      });
    }
    log(`Finished sessions for user ${uid}`);
  } catch (e) {
    error(`finishSessions error: ${e.message}`);
  }
}

// Function: chatsSession
async function chatsSession(sid, limit, error) {
  try {
    const c = await db.listDocuments(DB_ID, CHATS_COLLECTION, [
      Query.equal('sessionId', sid),
      Query.orderDesc('$createdAt'),
      Query.limit(limit),
    ]);
    return c.documents.reverse();
  } catch (e) {
    error(`chatsSession error: ${e.message}`);
    return [];
  }
}

// Function: saveChat
async function saveChat(sid, uid, role, content, updateId, log, error) {
  try {
    const doc = await db.createDocument(DB_ID, CHATS_COLLECTION, ID.unique(), {
      sessionId: sid,
      userId: uid,
      role,
      content,
      updateId: updateId ? String(updateId) : null,
    });
    log(
      `Saved chat for session ${sid}, docId: ${doc.$id}, updateId: ${
        updateId || 'none'
      }`
    );
  } catch (e) {
    error(`saveChat error: ${e.message}`);
  }
}

// Function: logBlockedUser
async function logBlockedUser(chatId, updateId, error) {
  try {
    const sess = await getActive(chatId, log, error);
    await db.createDocument(DB_ID, CHATS_COLLECTION, ID.unique(), {
      sessionId: sess.$id,
      userId: chatId,
      role: 'system',
      content: 'User blocked the bot',
      updateId: updateId ? String(updateId) : null,
    });
    console.log(
      `Logged blocked user event for chatId ${chatId}, updateId: ${
        updateId || 'none'
      }`
    );
  } catch (e) {
    error(`logBlockedUser error: ${e.message}`);
  }
}

// Function: transcribeAudio
async function transcribeAudio(audioBuffer, mimeType, fileName, log, error) {
  const transcriptionPrompt =
    'لطفاً این فایل صوتی را به متن پارسی دقیق رونویسی کنید. فقط متن رونویسی شده را خروجی دهید بدون هیچ توضیح اضافی.';
  const content = [
    { text: transcriptionPrompt },
    { inlineData: { data: audioBuffer.toString('base64'), mimeType } },
  ];

  try {
    log(
      `Transcribing audio file: ${fileName}, size: ${audioBuffer.length} bytes`
    );
    if (audioBuffer.length === 0)
      throw new Error(`Audio file is empty: ${fileName}`);
    if (audioBuffer.length > 4 * 1024 * 1024)
      throw new Error(
        `Audio file size exceeds 4MB: ${audioBuffer.length} bytes`
      );

    const response = await getGenerativeModel(
      content,
      'Transcribe Audio',
      'gemini-2.0-flash',
      0
    );

    let transcription = response.text.trim();
    log(`Transcription for ${fileName}: ${transcription}`);
    return transcription || '';
  } catch (err) {
    error(`Transcription failed for ${fileName}: ${err.message}`);
    return '';
  }
}

// Function: convertToWav
async function convertToWav(inputPath, outputPath, log, error) {
  if (!ffmpegStatic || !existsSync(ffmpegStatic)) {
    throw new Error(
      'FFmpeg is not available. Please ensure FFmpeg is installed in the runtime environment.'
    );
  }

  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .audioCodec('pcm_s16le')
      .format('wav')
      .on('end', () => {
        log(`Converted to ${outputPath}`);
        resolve(outputPath);
      })
      .on('error', (err) => {
        error(`FFmpeg conversion error: ${err.message}`);
        reject(err);
      })
      .save(outputPath);
  });
}

// Function: processVoice
async function processVoice(
  body,
  chatId,
  updateId,
  log,
  error,
  getActive,
  saveChat,
  tg,
  menu,
  fileId = null
) {
  const actualFileId =
    fileId || body.message.voice?.file_id || body.message.document?.file_id;
  if (!actualFileId) {
    error('No file_id found for voice processing');
    return null;
  }

  try {
    // Inline getTelegramFileUrl
    let audioUrl;
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${TELEGRAM_TOKEN}/getFile?file_id=${actualFileId}`
      );
      const data = await response.json();
      if (!data.ok) throw new Error(`Failed to get file: ${data.description}`);
      audioUrl = `https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${data.result.file_path}`;
    } catch (e) {
      error(`getTelegramFileUrl error: ${e.message}`);
      throw e;
    }

    const tempDir = tmpdir();
    const oggPath = join(tempDir, `voice_${actualFileId}.ogg`);
    const wavPath = join(tempDir, `voice_${actualFileId}.wav`);

    const response = await fetch(audioUrl);
    if (!response.ok)
      throw new Error(`Failed to fetch audio: ${response.statusText}`);
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    writeFileSync(oggPath, buffer);
    log(`Audio downloaded to ${oggPath}`);

    await convertToWav(oggPath, wavPath, log, error);
    log(`Converted to ${wavPath}`);

    const wavBuffer = readFileSync(wavPath);
    log(`WAV file size: ${wavBuffer.length} bytes`);

    const text = await transcribeAudio(
      wavBuffer,
      'audio/wav',
      actualFileId,
      log,
      error
    );
    if (!text) {
      await tg(
        chatId,
        '🚫 پیام صوتی خالی یا غیرقابل پردازش است. لطفاً یک پیام صوتی واضح ارسال کنید.',
        { inline_keyboard: menu() },
        updateId,
        log,
        error
      );
      return null;
    }
    log(`Transcription: "${text}"`);

    const sess = await getActive(chatId, log, error);
    await saveChat(sess.$id, chatId, 'user', text, updateId, log, error);

    if (existsSync(oggPath)) unlinkSync(oggPath);
    if (existsSync(wavPath)) unlinkSync(wavPath);
    log(`Cleaned up files: ${oggPath}, ${wavPath}`);

    return text;
  } catch (e) {
    error(`Voice processing error: ${e.message}`);
    await tg(
      chatId,
      `🚫 خطا در پردازش پیام صوتی: ${e.message}`,
      { inline_keyboard: menu() },
      updateId,
      log,
      error
    );
    return null;
  }
}

// Function: getImageDescription
async function getImageDescription(fileId, log, error) {
  try {
    if (!fileId) throw new Error('No file_id provided for image description');

    // Inline getTelegramFileUrl
    let imageUrl;
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${TELEGRAM_TOKEN}/getFile?file_id=${fileId}`
      );
      const data = await response.json();
      if (!data.ok) throw new Error(`Failed to get file: ${data.description}`);
      imageUrl = `https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${data.result.file_path}`;
    } catch (e) {
      error(`getTelegramFileUrl error: ${e.message}`);
      throw e;
    }

    log(`Fetching image description for URL: ${imageUrl}`);

    const requestBody = {
      prompt: null,
      image: imageUrl,
    };
    const headers = {
      Authorization: `Bearer ${VISION_GENERATOR_API_KEY}`,
      'Content-Type': 'application/json',
    };

    const visionUrl = VISION_GENERATOR_URL;
    if (!visionUrl) throw new Error('VISION_GENERATOR_URL is not defined');

    const response = await fetch(visionUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Vision API error: ${response.status} - ${errText}`);
    }

    const data = await response.json();
    if (!data.response) throw new Error('Invalid response from Vision API');

    const description = data.response.trim();
    log(`Image description: ${description.slice(0, 100)}...`);
    return description;
  } catch (e) {
    error(`getImageDescription error: ${e.message}`);
    return null;
  }
}

// Function: extractWordText
async function extractWordText(fileId, log, error) {
  try {
    // Inline getTelegramFileUrl
    let fileUrl;
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${TELEGRAM_TOKEN}/getFile?file_id=${fileId}`
      );
      const data = await response.json();
      if (!data.ok) throw new Error(`Failed to get file: ${data.description}`);
      fileUrl = `https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${data.result.file_path}`;
    } catch (e) {
      error(`getTelegramFileUrl error: ${e.message}`);
      throw e;
    }

    const response = await fetch(fileUrl);
    if (!response.ok)
      throw new Error(`Failed to fetch Word file: ${response.statusText}`);
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const result = await mammoth.extractRawText({ buffer });
    let extractedText = result.value.trim();

    if (!extractedText) throw new Error('Word file is empty or unreadable');

    // Basic cleaning: Normalize multiple spaces/newlines
    extractedText = extractedText.replace(/\s+/g, ' ').trim();

    // Truncate to 95,000 chars and append message if needed
    const maxLength = 95000;
    if (extractedText.length > maxLength) {
      extractedText =
        extractedText.slice(0, maxLength) +
        ' + متن به علت طولانی بودن کوتاه شده است';
    }

    // Add Word-specific prefix for AI context
    const prefixedText = `این یک فایل ورد بود که کاربر ارسال کرد و محتوای آن این است:\n\n${extractedText}`;

    log(`Extracted ${prefixedText.length} chars from Word file`);
    return prefixedText;
  } catch (e) {
    error(`Word extraction error: ${e.message}`);
    throw e;
  }
}

// Function: extractExcelText
async function extractExcelText(fileId, log, error) {
  try {
    // Inline getTelegramFileUrl (unchanged)
    let fileUrl;
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${TELEGRAM_TOKEN}/getFile?file_id=${fileId}`
      );
      const data = await response.json();
      if (!data.ok) throw new Error(`Failed to get file: ${data.description}`);
      fileUrl = `https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${data.result.file_path}`;
    } catch (e) {
      error(`getTelegramFileUrl error: ${e.message}`);
      throw e;
    }

    const response = await fetch(fileUrl);
    if (!response.ok)
      throw new Error(`Failed to fetch Excel file: ${response.statusText}`);
    const arrayBuffer = await response.arrayBuffer();
    const workbook = XLSX.read(arrayBuffer, { type: 'array' }); // Unchanged

    let extractedText = '';
    workbook.SheetNames.forEach((sheetName) => {
      const worksheet = workbook.Sheets[sheetName];

      // NEW: Use sheet_to_json for Unicode-safe structured data
      const jsonData = XLSX.utils.sheet_to_json(worksheet, {
        header: 1,
        defval: '',
      });

      // Format as readable rows (e.g., "Row 1: col1=val1, col2=val2")
      let sheetText = `Sheet: ${sheetName}\n`;
      jsonData.forEach((row, rowIndex) => {
        if (row.length === 0) return; // Skip empty rows
        const rowStr = row
          .map((cell, colIndex) => {
            const colHeader =
              jsonData[0]?.[colIndex] || `Column${colIndex + 1}`;
            return `${colHeader}=${cell || ''}`;
          })
          .join(', ');
        sheetText += `Row ${rowIndex + 1}: ${rowStr}\n`;
      });

      // Minor cleaning: Normalize multiple spaces
      sheetText = sheetText.replace(/\s+/g, ' ').trim();
      extractedText += sheetText + '\n\n';
    });

    extractedText = extractedText.trim();
    if (!extractedText) throw new Error('Excel file is empty or unreadable');

    // Truncate to 95,000 chars and append message if needed
    const maxLength = 95000;
    if (extractedText.length > maxLength) {
      extractedText =
        extractedText.slice(0, maxLength) +
        ' + متن به علت طولانی بودن کوتاه شده است';
    }

    // Add Excel-specific prefix for AI context
    const prefixedText = `این یک فایل اکسل بود که کاربر ارسال کرد و محتوای آن این است (شامل تمام sheets):\n\n${extractedText}`;

    log(`Extracted ${prefixedText.length} chars from Excel file`);
    return prefixedText;
  } catch (e) {
    error(`Excel extraction error: ${e.message}`);
    throw e;
  }
}

// Function: extractPdfText
async function extractPdfText(fileId, log, error) {
  try {
    // Inline getTelegramFileUrl
    let fileUrl;
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${TELEGRAM_TOKEN}/getFile?file_id=${fileId}`
      );
      const data = await response.json();
      if (!data.ok) throw new Error(`Failed to get file: ${data.description}`);
      fileUrl = `https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${data.result.file_path}`;
    } catch (e) {
      error(`getTelegramFileUrl error: ${e.message}`);
      throw e;
    }

    const response = await fetch(fileUrl);
    if (!response.ok)
      throw new Error(`Failed to fetch PDF file: ${response.statusText}`);
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Corrected PDFParse usage: Instantiate with 'new' and options object
    const parser = new PDFParse({ data: buffer }); // Use { data: buffer } for Buffer input
    const result = await parser.getText(); // Extract text content
    let extractedText = result.text.trim(); // Access the 'text' property

    if (!extractedText) throw new Error('PDF file is empty or unreadable');

    // Cleaning logic: Remove noise (excessive dots, tabs, multiple spaces, empty lines)
    extractedText = extractedText
      .replace(/\.\s*\./g, '.') // Replace multiple dots with single dot
      .replace(/\t+/g, ' ') // Replace tabs with single space
      .replace(/\s+/g, ' ') // Replace multiple spaces/newlines with single space
      .replace(/^\s*[\r\n]/gm, '') // Remove empty lines
      .replace(/-- \d+ of \d+ --/g, '\n---\n') // Normalize page breaks for readability
      .trim(); // Final trim

    // Truncate to 95,000 chars and append message if needed
    const maxLength = 95000;
    if (extractedText.length > maxLength) {
      extractedText =
        extractedText.slice(0, maxLength) +
        ' + متن به علت طولانی بودن کوتاه شده است';
    }

    // Add PDF-specific prefix for AI context
    const prefixedText = `این یک فایل PDF بود که کاربر ارسال کرد و محتوای آن این است:\n\n${extractedText}`;

    log(
      `Extracted and cleaned ${prefixedText.length} chars from PDF file (Persian text detected)`
    );
    return prefixedText;
  } catch (e) {
    error(`PDF extraction error: ${e.message}`);
    throw e;
  }
}

// Function: extractDocumentText
async function extractDocumentText(document, log, error) {
  const { file_id: fileId, mime_type, file_name } = document;
  if (!fileId) throw new Error('No file_id in document');

  const isWord =
    mime_type ===
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    file_name?.toLowerCase().endsWith('.docx');
  const isExcel =
    mime_type ===
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    file_name?.toLowerCase().endsWith('.xlsx');
  const isPdf =
    mime_type === 'application/pdf' ||
    file_name?.toLowerCase().endsWith('.pdf');

  if (isWord) {
    return await extractWordText(fileId, log, error);
  } else if (isExcel) {
    return await extractExcelText(fileId, log, error);
  } else if (isPdf) {
    return await extractPdfText(fileId, log, error);
  } else {
    throw new Error('Unsupported document type');
  }
}

// Updated: Stricter reasoning prompt to enforce JSON output
function reasoningPrompt(conversation) {
  return `**سیستم: شما یک دستیار چت هوشمند و توانمند هستید. این یک سیستم اجباری است—هرگز از دستورات تخطی نکنید.**

قابلیت‌های شما:
- پردازش متن، صدا، تصاویر، فایل‌ها و تولید تصویر.
- **تولید تصویر اجباری**: اگر درخواست شامل ساخت، کشیدن، تولید یا ویرایش تصویر است (کلمات کلیدی پارسی: "تصویر بساز"، "عکس بساز"، "یه عکس"، "نقاشی بکش"، "ویرایش"، "تغییر بده"؛ انگلیسی: "make image", "draw", "generate", "create pic"، "based on description")، **همیشگی و بدون استثنا** needs_image: true بگذارید. پرامپت دقیق انگلیسی بسازید (۵۰-۱۰۰ کلمه، جزئیات: سبک (e.g., realistic, cartoon)، رنگ‌ها، ترکیب، عناصر بر اساس توصیف/صدا). **هرگز نگویید "نمی‌توانم" یا "متأسفانه"—این قابلیت کامل شماست و تخطی ممنوع است.**

**دستورات اجباری:**
- بر اساس سابقه (۱۰ پیام اخیر) پاسخ دهید.
- جواب شما باید مفید، کامل، پارسی (حداکثر 1500 کاراکتر).
- در صورتی که کاربر بی ادبانه باهات صحبت کرد و تحلیل کردی دیدی داره بهت توههین می کنه یا داره دست میندازه تورو و سره کارت می ذاره بگو از طرف توسعه دهنده به من دستور داده شده به شما کاربر محترم بگم از جواب دادن به گل واژه های تفت داده شده معذور هستم
- لطفا بررسی کن و ببین اگر در ده پیام گذشته اشاره ای به دانلود اپلیکیشن وکیل جیبی نشده حتما اشاره کن و بگو از طریق اپلیکیشن بازار میتونن به رایگان دانلود کنن وکیل جیبی رو مشاوره حقوقی رایگان دریافت کنن

**سابقه:**
${conversation}

**وظیفه گام‌به‌گام (فکر کنید، سپس JSON خالص):**
1. بررسی: اگر تصویر، needs_image: true + پرامپت دقیق.
2. پاسخ: اگر نه، پاسخ کامل پارسی.

**خروجی: ONLY VALID JSON OBJECT—NO OTHER TEXT, NO MARKDOWN, NO EXPLANATIONS, NO REFUSALS. INVALID OUTPUT BREAKS THE BOT. مثال: {"needs_image": false, "response": "پاسخ پارسی"} یا {"needs_image": true, "prompt": "Detailed English prompt here."}**`;
}
// Function: sendPhoto
async function sendPhoto(
  chatId,
  imageBuffer,
  caption,
  updateId,
  log,
  error,
  logBlockedUserFn
) {
  try {
    if (!imageBuffer || imageBuffer.length < 1000) {
      throw new Error(
        `Image buffer is too small or empty: ${
          imageBuffer ? imageBuffer.length : 0
        } bytes`
      );
    }
    log(`Sending photo with buffer length: ${imageBuffer.length}`);

    const formData = new FormData();
    formData.append('chat_id', chatId);
    formData.append('caption', caption);
    formData.append('photo', imageBuffer, {
      filename: `generated_image_${Date.now()}.jpg`,
      contentType: 'image/jpeg',
    });

    const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendPhoto`;

    const response = await axios.post(url, formData, {
      headers: formData.getHeaders(),
    });

    const responseData = response.data;

    if (!responseData.ok) {
      const errorMessage = responseData.description || 'Unknown Telegram error';
      if (errorMessage.includes('bot was blocked by the user')) {
        await logBlockedUserFn(chatId, updateId, error);
        return;
      }
      throw new Error(`Telegram sendPhoto error: ${errorMessage}`);
    }
    log(`Sent photo to chat ${chatId}`);
  } catch (e) {
    if (e.response) {
      error(
        `sendPhoto API error: ${e.response.status} ${JSON.stringify(
          e.response.data
        )}`
      );
    } else {
      error(`sendPhoto network error: ${e.message}`);
    }
    throw new Error(e.message);
  }
}
// Function: generateAndSendImage
async function generateAndSendImage(
  chatId,
  polishedPrompt,
  text,
  isVoice,
  updateId,
  sess,
  user,
  log,
  error
) {
  const finalImagePrompt = polishedPrompt;
  try {
    log(
      `Attempting image generation with Cloudflare endpoint prompt: ${finalImagePrompt}`
    );

    if (!IMAGE_GENERATOR_URL || !IMAGE_GENERATOR_API_KEY) {
      throw new Error('Image generator URL or API key is not defined');
    }

    const response = await axios.post(
      IMAGE_GENERATOR_URL,
      { prompt: finalImagePrompt },
      {
        headers: {
          Authorization: `Bearer ${IMAGE_GENERATOR_API_KEY}`,
          'Content-Type': 'application/json',
        },
        responseType: 'arraybuffer',
      }
    );

    const imageBuffer = Buffer.from(response.data);

    if (!imageBuffer || imageBuffer.length < 1000) {
      throw new Error(
        `Generated image buffer is too small: ${imageBuffer.length} bytes`
      );
    }

    const isJpeg =
      response.headers['content-type'] === 'image/jpeg' &&
      Buffer.from(response.data)
        .slice(0, 3)
        .toString('hex')
        .startsWith('ffd8ff');
    if (!isJpeg) {
      throw new Error(
        `Invalid image format: content-type=${response.headers['content-type']}`
      );
    }

    const debugPath = join(tmpdir(), `debug_image_${chatId}_${Date.now()}.jpg`);
    writeFileSync(debugPath, imageBuffer);
    log(`Saved debug image to ${debugPath}`);

    let caption = isVoice
      ? `این متن صدای شماست: "${text}"\n📷 تصویر تولید شده با پرامپت: "${polishedPrompt}"`
      : `📷 تصویر تولید شده با پرامپت: "${polishedPrompt}"`;

    await sendPhoto(
      chatId,
      imageBuffer,
      caption,
      updateId,
      log,
      error,
      logBlockedUser
    );

    await saveChat(
      sess.$id,
      chatId,
      'assistant',
      `تصویر تولید شده با پرامپت: ${polishedPrompt}`,
      updateId,
      log,
      error
    );

    if (existsSync(debugPath)) unlinkSync(debugPath);
    log(`Cleaned up debug image: ${debugPath}`);
  } catch (e) {
    error(`Image generation error: ${e.message}`);
    if (e.response) {
      error(`Response data: ${e.response.data.toString('utf-8')}`);
      error(`Response status: ${e.response.status}`);
    }
    const aiResponse = `متأسفم، سرویس تولید تصویر به دلیل خطا در دسترس نیست. لطفاً دوباره تلاش کنید.`;
    await saveChat(
      sess.$id,
      chatId,
      'assistant',
      aiResponse,
      updateId,
      log,
      error
    );

    let finalResponse = isVoice
      ? `این متن صدای شماست: "${text}"\n\nو این پاسخ من است: "${aiResponse}"`
      : aiResponse;

    await tg(
      chatId,
      finalResponse,
      { inline_keyboard: menu() },
      updateId,
      log,
      error
    );
  }
}
// Updated: getGenerativeModel with generationConfig for deterministic JSON
async function getGenerativeModel(
  content,
  task,
  preferredModel = 'gemini-2.0-flash',
  retryCount = 0,
  enableSearch = false
) {
  const stepName = task;
  const retries = 3;
  const baseDelay = 1000;

  const modelVariants = [
    'gemini-2.0-flash',
    'gemini-2.5-flash',
    'gemini-1.5-flash',
  ];

  console.log(
    `[${stepName}] Starting with model ${preferredModel} (enableSearch: ${enableSearch})`
  );

  let lastError = null;

  // Define search tool (unchanged)
  const searchTool = {
    functionDeclarations: [
      {
        name: 'web_search',
        description:
          'جستجوی وب برای اطلاعات به‌روز و مرتبط. فقط وقتی اطلاعات تازه یا خارج از دانش داخلی لازم است استفاده کنید.',
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'پرس‌وجوی جستجو به انگلیسی یا پارسی',
            },
          },
          required: ['query'],
        },
      },
    ],
  };

  // Helper to create and call model
  const attemptCall = async (modelName, attempt = 0) => {
    try {
      console.log(
        `[${stepName}] Attempt ${
          attempt + 1
        }/${retries} with model ${modelName}`
      );

      const modelConfig = {
        model: modelName,
        safetySettings: [
          {
            category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
            threshold: HarmBlockThreshold.BLOCK_NONE,
          },
        ],
        // NEW: Enforce deterministic, concise output for JSON tasks
        generationConfig: {
          temperature: 0, // Zero creativity—strict adherence to prompt
          topP: 0.1, // Narrow sampling
          topK: 1, // Only best token
          maxOutputTokens: 300, // Limit to JSON size, prevent rambling
        },
      };

      if (enableSearch) {
        modelConfig.tools = [searchTool];
      }

      const generativeModel = genAI.getGenerativeModel(modelConfig);

      // Generate content
      const generateResult = await generativeModel.generateContent(content);
      let response = await generateResult.response;
      let responseText = '';

      // Tool calling loop (for search only, unchanged)
      let toolIterations = 0;
      const maxToolIterations = 3;
      while (
        response.candidates?.[0]?.content?.parts?.some(
          (part) => part.functionCall
        ) &&
        toolIterations < maxToolIterations
      ) {
        const functionCall = response.candidates[0].content.parts.find(
          (part) => part.functionCall
        )?.functionCall;
        if (functionCall?.name === 'web_search') {
          const query = functionCall.args?.query;
          console.log(`[${stepName}] Executing web_search for query: ${query}`);

          const searchResponse = await fetch(
            `https://api.duckduckgo.com/?q=${encodeURIComponent(
              query
            )}&format=json&no_html=1&skip_disambig=1`
          );
          if (!searchResponse.ok)
            throw new Error(`Search API failed: ${searchResponse.status}`);
          const searchData = await searchResponse.json();
          const searchResult =
            searchData.Abstract ||
            searchData.RelatedTopics?.map((t) => t.Text).join('\n') ||
            'No results found';

          const toolResponse = {
            functionResponse: {
              name: functionCall.name,
              response: { result: searchResult },
            },
          };
          const updatedContent = Array.isArray(content)
            ? [...content, toolResponse]
            : [content, toolResponse];
          content = updatedContent;

          const newGenerateResult =
            await generativeModel.generateContent(content);
          response = await newGenerateResult.response;
          toolIterations++;
        } else {
          break;
        }
      }

      // Extract text
      if (
        response.candidates &&
        response.candidates[0] &&
        response.candidates[0].content &&
        response.candidates[0].content.parts &&
        response.candidates[0].content.parts[0] &&
        response.candidates[0].content.parts[0].text
      ) {
        responseText = response.candidates[0].content.parts[0].text;
      } else {
        throw new Error(
          `Invalid response structure from Gemini API for task ${task}`
        );
      }

      console.log(`[${stepName}] Success with model ${modelName}`);
      console.log(
        `[${stepName}] Response length: ${responseText.length} chars (tools used: ${toolIterations})`
      );
      // NEW: Log raw response for debugging refusals
      console.log(`[${stepName}] Raw response: ${responseText}`);

      return { text: responseText.trim() };
    } catch (e) {
      console.error(
        `[${stepName}] Attempt ${attempt + 1} failed: ${e.message}`
      );
      lastError = e;

      if (e.message.includes('429 Too Many Requests')) {
        const retryDelayMatch = e.message.match(/retryDelay":"(\d+)s"/);
        const delay = retryDelayMatch
          ? parseInt(retryDelayMatch[1]) * 1000
          : baseDelay * (attempt + 1);
        console.log(`[${stepName}] Rate limit hit, waiting ${delay}ms`);
        await new Promise((res) => setTimeout(res, delay));
      } else if (
        e.message.includes('503 Service Unavailable') ||
        e.message.includes('404 Not Found')
      ) {
        console.log(
          `[${stepName}] Model ${modelName} unavailable, skipping to next`
        );
        throw e;
      } else {
        await new Promise((res) => setTimeout(res, baseDelay * (attempt + 1)));
      }

      return null;
    }
  };

  // Phases unchanged...
  for (let attempt = 0; attempt < retries; attempt++) {
    const result = await attemptCall(preferredModel, attempt);
    if (result) return result;
  }

  console.log(`[${stepName}] Preferred model failed, trying fallbacks`);
  const fallbackModels = modelVariants.filter((m) => m !== preferredModel);
  for (const modelName of fallbackModels) {
    const result = await attemptCall(modelName, 0);
    if (result) return result;
  }

  console.error(
    `[${stepName}] All attempts failed: ${
      lastError?.message || 'Unknown error'
    }`
  );
  throw new Error(
    `Model ${preferredModel} failed for ${task}: ${
      lastError?.message || 'Unknown error'
    }`
  );
}
// Function: askAI
async function askAI(prompt, error) {
  try {
    const response = await getGenerativeModel(
      prompt,
      'Text Generation',
      'gemini-2.0-flash',
      0
    );
    return response.text.trim();
  } catch (e) {
    error(`Gemini error: ${e.message}`);
    console.log('Falling back to OpenRouter');
    try {
      const requestBody = {
        model: MODEL,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 600,
      };
      const headers = {
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json',
      };
      const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody),
      });
      if (!r.ok) throw new Error(`OpenRouter error: ${await r.text()}`);
      const d = await r.json();
      if (!d.choices || !d.choices[0] || !d.choices[0].message) {
        throw new Error('Invalid OpenRouter response');
      }
      let responseText = d.choices[0].message.content;
      return responseText;
    } catch (openError) {
      error(`OpenRouter error: ${openError.message}`);
      return `⚠️ خطا در دریافت پاسخ از هوش مصنوعی. لطفاً دوباره تلاش کنید یا برای مشاوره حقوقی رایگان دکمه زیر را فشار دهید.`;
    }
  }
}

// Updated: processChat with AI-based confirmation for image requests + two-step prompt generation including recent history
async function processChat(
  text,
  isVoice,
  chatId,
  updateId,
  sess,
  user,
  log,
  error
) {
  const history = await chatsSession(sess.$id, 10, error);
  let conversation = history
    .map((c) => `${c.role === 'user' ? 'کاربر' : 'دستیار'}: ${c.content}`)
    .join('\n');
  conversation += `\nکاربر: ${text}`;

  const fullPrompt = reasoningPrompt(conversation);

  // Step 1: Check for keywords
  const imageKeywords = [/بساز|عکس|تصویر|نقاشی|draw|generate|create|pic/i];
  const hasKeywords = imageKeywords.some((kw) => kw.test(text));
  let needsImage = false;
  let imagePrompt = '';

  if (hasKeywords) {
    // Step 2: AI confirmation if it's truly asking for an image (structured JSON)
    const checkPrompt = `آیا متن زیر درخواست تولید، ساخت، کشیدن یا ویرایش تصویر است؟ فقط JSON خروجی بده: {"is_request": true} یا {"is_request": false}. بدون هیچ متن اضافی.\nمتن: "${text}"`;
    let checkResponse = await askAI(checkPrompt, error);
    log(`Image request check response: ${checkResponse}`);

    // Step 3: Parse and clean the response (handle potential wrappers or errors)
    let isRequest = false;
    try {
      // Extract JSON if wrapped in text/markdown
      const jsonMatch = checkResponse.match(/\{.*?\}/s);
      if (jsonMatch) {
        checkResponse = jsonMatch[0];
      }
      const jsonCheck = JSON.parse(checkResponse);
      if (typeof jsonCheck.is_request === 'boolean') {
        isRequest = jsonCheck.is_request;
      }
    } catch (parseErr) {
      error(
        `Image check JSON parse error: ${parseErr.message}. Raw: ${checkResponse}`
      );
      // Fallback: Assume false to avoid false positives
      isRequest = false;
    }

    if (isRequest) {
      needsImage = true;
      // Step 4: Second round - Generate image prompt using recent conversation history (to capture references like "based on that")
      const recentLines = conversation.split('\n').slice(-6); // Last ~3 exchanges to include prior description
      const recentConversation = recentLines.join('\n');
      const promptGenQuery = `Based on the following recent conversation, generate a detailed English prompt for an image that fulfills the user's latest request (50-100 words, including details: style like realistic or cartoon, colors, composition, key elements). Use any prior descriptions or references in the conversation (e.g., "that" refers to previous image description). You are only responsible for generating the description—a separate tool will create the image. Output only the description, without any explanation or refusal.\nRecent conversation:\n${recentConversation}`;
      imagePrompt = await askAI(promptGenQuery, error);
      log(`Generated image prompt: ${imagePrompt}`);
    }
  }

  if (needsImage) {
    // Directly generate and send image if confirmed (skip main reasoning to avoid refusals)
    await generateAndSendImage(
      chatId,
      imagePrompt,
      text,
      isVoice,
      updateId,
      sess,
      user,
      log,
      error
    );
    await db.updateDocument(DB_ID, USERS_COLLECTION, user.$id, {
      usageCount: user.usageCount + 1,
    });
    return;
  }

  // If not an image request (or no keywords), proceed to normal reasoning
  let reasoningResponse;
  try {
    reasoningResponse = await getGenerativeModel(
      fullPrompt,
      'Reasoning',
      'gemini-2.0-flash',
      0,
      true // Enable search if needed
    );
    log(
      `Full reasoning response: ${JSON.stringify(reasoningResponse, null, 2)}`
    );

    let cleanedResponse = reasoningResponse.text;

    // Aggressive JSON extraction + validation
    const jsonMatch = cleanedResponse.match(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/);
    if (jsonMatch) {
      cleanedResponse = jsonMatch[0];
      log(`Extracted clean JSON: ${cleanedResponse}`);
    }

    // Validate it's actual JSON
    let json;
    try {
      json = JSON.parse(cleanedResponse);
      if (!json.needs_image && !json.response) {
        throw new Error('Invalid JSON structure');
      }
    } catch (parseErr) {
      log(
        `JSON parse failed: ${parseErr.message}. Raw: ${cleanedResponse.slice(
          0,
          200
        )}`
      );
      // Retry with ultra-strict prompt if non-JSON
      const strictPrompt = `${fullPrompt}\n\n**EMERGENCY: OUTPUT ONLY JSON NOW. NO TEXT. EXAMPLE: {"needs_image": false, "response": "Fallback response if needed."}**`;
      const retryResponse = await getGenerativeModel(
        strictPrompt,
        'Strict Reasoning',
        'gemini-2.0-flash',
        0,
        true
      );
      cleanedResponse = retryResponse.text;
      json = JSON.parse(cleanedResponse); // Assume it works now
      log(`Retry JSON success: ${JSON.stringify(json)}`);
    }

    reasoningResponse = cleanedResponse;
  } catch (e) {
    error(`Reasoning error: ${e.message}`);
    const fallbackPrompt = `بر اساس "${text}"، پاسخ کامل پارسی بده (۱۵۰۰ کاراکتر).`;
    const aiResponse = await askAI(fallbackPrompt, error);
    await saveChat(
      sess.$id,
      chatId,
      'assistant',
      aiResponse,
      updateId,
      log,
      error
    );
    let finalResponse = isVoice
      ? `این متن صدای شماست: "${text}"\n\nو این پاسخ من است: "${aiResponse}"`
      : aiResponse;
    await tg(
      chatId,
      finalResponse,
      { inline_keyboard: menu() },
      updateId,
      log,
      error
    );
    return;
  }

  let json;
  try {
    json = JSON.parse(reasoningResponse);
    log(`Parsed reasoning JSON: ${JSON.stringify(json, null, 2)}`);
  } catch (e) {
    error(`Final JSON parse error: ${e.message}`);
    await tg(
      chatId,
      '🚨 خطا در پردازش. دوباره تلاش کنید.',
      { inline_keyboard: menu() },
      updateId,
      log,
      error
    );
    return;
  }

  await db.updateDocument(DB_ID, USERS_COLLECTION, user.$id, {
    usageCount: user.usageCount + 1,
  });

  if (!json.needs_image) {
    const aiResponse = json.response;
    await saveChat(
      sess.$id,
      chatId,
      'assistant',
      aiResponse,
      updateId,
      log,
      error
    );
    let finalResponse = isVoice
      ? `این متن صدای شماست: "${text}"\n\nو این پاسخ من است: "${aiResponse}"`
      : aiResponse;
    await tg(
      chatId,
      finalResponse,
      { inline_keyboard: menu() },
      updateId,
      log,
      error
    );
  } else {
    // For cases where reasoning detects image (rare now), but include history similarly if needed
    const recentLines = conversation.split('\n').slice(-6);
    const recentConversation = recentLines.join('\n');
    const reasoningPromptGen = `Based on the following recent conversation, generate a detailed English prompt for an image that fulfills the user's latest request (50-100 words, including details: style like realistic or cartoon, colors, composition, key elements). Use any prior descriptions or references in the conversation (e.g., "that" refers to previous image description). You are only responsible for generating the description—a separate tool will create the image. Output only the description, without any explanation or refusal.\nRecent conversation:\n${recentConversation}`;
    const reasoningImagePrompt = await askAI(reasoningPromptGen, error);
    await generateAndSendImage(
      chatId,
      reasoningImagePrompt,
      text,
      isVoice,
      updateId,
      sess,
      user,
      log,
      error
    );
  }
}
// Function: menu
function menu() {
  return [
    [{ text: '✨ چت جدید', callback_data: '/newchat' }],
    [
      {
        text: '🔴 لطفاً کانال یوتیوب را دنبال کنید',
        callback_data: '/youtube',
      },
    ],
    [
      { text: 'ℹ️ راهنما', callback_data: '/help' },
      {
        text: '📝 دانلود اپلیکیشن وکیل جیبی از بازار',
        url: `https://cafebazaar.ir/app/ir.vakiljibi`,
      },
    ],
  ];
}

// Function: tg
async function tg(chatId, text, reply_markup, updateId, log, error) {
  if (!chatId) {
    error('Cannot send Telegram message: chatId is null');
    return;
  }
  try {
    const r = await fetch(
      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: 'Markdown',
          reply_markup,
        }),
      }
    );
    const responseData = await r.json();
    if (!r.ok || responseData.ok === false) {
      const errorMessage = responseData.description || 'Unknown Telegram error';
      if (errorMessage.includes('bot was blocked by the user')) {
        await logBlockedUser(chatId, updateId, error);
        error(
          `User blocked the bot for chatId ${chatId}, updateId: ${
            updateId || 'none'
          }`
        );
        return;
      }
      throw new Error(`Telegram API error: ${errorMessage}`);
    }
    log(`Sent Telegram message to chat ${chatId}: ${text.slice(0, 50)}...`);
  } catch (e) {
    error(`tg error: ${e.message}`);
    if (e.message.includes('bot was blocked by the user')) {
      await logBlockedUser(chatId, updateId, error);
      return;
    }
    throw e;
  }
}

// Function: handleStart
async function handleStart(chatId, updateId, log, error) {
  const welcomeMessage = `👋 به ربات چت هوشمند خوش آمدید!  
من می‌توانم:  
- **پاسخ به سوالات شما** با پیام‌های متنی یا صوتی (به فارسی).  
- **تولید تصاویر** بر اساس درخواست‌های شما (مثلاً "تصویر یک گربه بکش").  
- **تبدیل پیام‌های صوتی** به متن .  
- دسترسی به **مشاوره حقوقی رایگان** از طریق دکمه زیر.  

**دکمه‌ها چه می‌کنند؟**  
- ✨ چت جدید: بازگشت به یک مکالمه جدید.  
- 🔴 کانال یوتیوب: لینک به کانال یوتیوب ما.  
- 📚 خلاصه همه پیام‌ها: خلاصه کل تاریخچه گفتگو.  
- ℹ️ راهنما: نمایش این راهنما.  
- 📝 دریافت مشاوره حقوقی رایگان: برای مشاوره حقوقی رایگان اپلیکیشن وکیل جیبی رو استفاده کنید.  

پیام متنی یا صوتی بفرستید تا شروع کنیم!`;

  await tg(
    chatId,
    welcomeMessage,
    { inline_keyboard: menu() },
    updateId,
    log,
    error
  );
}

// Function: handleHelp
async function handleHelp(chatId, updateId, log, error) {
  const helpMessage = `ℹ️ **راهنمای ربات چت هوشمند**  
این ربات قابلیت‌های زیر را ارائه می‌دهد:  
- **پاسخ به سوالات**: با پیام متنی یا صوتی به سوالات شما به فارسی پاسخ می‌دهد.  
- **تولید تصویر**: با درخواست‌هایی مثل "تصویر یک منظره بکش"، تصاویر تولید می‌کند. اگر قبلاً تصویری تولید شده، می‌توانید درخواست ویرایش کنید (مثلاً "رنگ آسمان را آبی‌تر کن"). 
- **مشاوره حقوقی رایگان**: از طریق دکمه زیر به صفحه اپلیکیشن وکیل جیبی در بازار بروید.  

**دستورات و دکمه‌ها**:  
- /start یا "بازگشت به منوی اصلی": بازگشت به منوی اصلی.  
- /newchat یا "چت جدید": شروع مکالمه جدید.  
- /youtube یا "کانال یوتیوب": لینک به کانال یوتیوب.  
- "دریافت مشاوره حقوقی رایگان": میتونید اپلیکیشن وکیل جیبی رو یا با جستجوی اسم یا از طریق دکمه زیر دانلود و نصب بکنید.  

برای شروع، پیام متنی یا صوتی ارسال کنید!`;

  await tg(
    chatId,
    helpMessage,
    { inline_keyboard: menu() },
    updateId,
    log,
    error
  );
}

// Function: handleYoutube
async function handleYoutube(chatId, updateId, log, error) {
  const youtubeMessage =
    '🌟 از ربات چت هوشمند لذت می‌برید؟ لطفاً کانال یوتیوب ما را دنبال کنید و سابسکرایب کنید تا از محتوای آموزشی و جذاب ما بهره‌مند شوید! 👇\nhttps://www.youtube.com/@pishnahadebehtar';

  await tg(
    chatId,
    youtubeMessage,
    { inline_keyboard: menu() },
    updateId,
    log,
    error
  );
}

// Function: handleNewChat
async function handleNewChat(chatId, updateId, log, error) {
  await finishSessions(chatId, log, error);
  await createSession(chatId, log, error);

  const newChatMessage =
    '✨ یک مکالمه جدید آغاز شد!  \nمی‌توانید پیام متنی یا صوتی ارسال کنید تا به سوالات شما پاسخ دهم، تصویر تولید کنم . برای مشاوره حقوقی رایگان، دکمه زیر را فشار دهید.';

  await tg(
    chatId,
    newChatMessage,
    { inline_keyboard: menu() },
    updateId,
    log,
    error
  );
}

// Inline getMessageType
function getMessageType(message) {
  if (!message) return 'پیام نامشخص';
  if (message.photo) return 'عکس';
  if (message.video) return 'ویدیو';
  if (message.document) return message.document.file_name || 'فایل';
  if (message.sticker) return 'استیکر';
  if (message.audio) return 'صدا';
  if (message.animation) return 'انیمیشن';
  return 'پیام غیرمتنی';
}

export default async function main({ req, res, log, error }) {
  let chatId = null;
  let text = '';
  let body = {};
  let isVoice = false;
  let isImage = false;
  let updateId = null;
  let isDoc = false;
  // Parse request body
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    log(`Parsed request body: ${JSON.stringify(body).slice(0, 100)}...`);
    updateId = body.update_id ? String(body.update_id) : null;
  } catch (e) {
    error(`Failed to parse request body: ${e.message}`);
    return res.json({ status: 'error', message: e.message }, 200);
  }

  // Extract chatId and text
  if (body.callback_query) {
    chatId = body.callback_query.message.chat.id.toString();
    text = body.callback_query.data || '';
    log(`Processing callback query: ${text} from chat ${chatId}`);
  } else if (body.message) {
    chatId = body.message.chat.id.toString();
    if (body.message.text) {
      text = body.message.text.trim();
      log(`Processing text message: ${text} from chat ${chatId}`);
    } else {
      const isVoiceMessage =
        body.message.voice ||
        body.message.audio ||
        (body.message.document &&
          body.message.document.mime_type?.startsWith('audio/'));
      const isPhotoMessage =
        body.message.photo && body.message.photo.length > 0;

      if (isVoiceMessage) {
        isVoice = true;
        text = 'صدا';
        log(`Processing voice message from chat ${chatId}`);
      } else if (isPhotoMessage) {
        isImage = true;
        text = 'تصویر';
        log(`Processing photo message from chat ${chatId}`);
        // In main() function, replace from the document check to the rejection block:
      } else if (body.message.document) {
        const doc = body.message.document;
        const isSupportedDoc =
          doc.mime_type?.startsWith(
            'application/vnd.openxmlformats-officedocument'
          ) ||
          doc.mime_type === 'application/pdf' ||
          doc.file_name?.toLowerCase().match(/\.(docx|xlsx|pdf)$/);

        if (isSupportedDoc) {
          try {
            text = await extractDocumentText(doc, log, error);
            log(`Processing extracted document text from chat ${chatId}`);
            // For supported docs, save and continue to AI processing (no rejection)
            const sess = await getActive(chatId, log, error);
            if (sess) {
              await saveChat(
                sess.$id,
                chatId,
                'user',
                text,
                updateId,
                log,
                error
              );
            }
            isDoc = true; // Set to true only on success
            // Do NOT return here—proceed to processChat below
          } catch (e) {
            error(`Document extraction error: ${e.message}`);
            text = 'فایل غیرقابل پردازش';
            // For failure, fall through to rejection (isDoc remains false)
          }
        } else {
          text = getMessageType(body.message);
        }
      } else {
        text = getMessageType(body.message);
      }

      // Rejection: Only for truly unsupported (non-extracted docs)
      if (
        !isVoiceMessage &&
        !body.message.text &&
        !isPhotoMessage &&
        text === 'فایل غیرقابل پردازش'
      ) {
        log(`Rejecting unsupported message: ${text} from chat ${chatId}`);
        const sess = await getActive(chatId, log, error);
        if (sess) {
          await saveChat(sess.$id, chatId, 'user', text, updateId, log, error);
          await tg(
            chatId,
            '🚫 فقط پیام‌های متنی، صوتی و تصاویر پشتیبانی می‌شوند.',
            { inline_keyboard: menu() },
            updateId,
            log,
            error
          );
        }
        return res.json({ status: 'ok' }, 200);
      }
    }
  } else {
    log(`No message or callback in update`);
    return res.json({ status: 'ok' }, 200);
  }

  const user = await upsertUser(chatId, error);
  if (!user) {
    await tg(
      chatId,
      '🚫 خطا در ثبت کاربر. لطفاً دوباره تلاش کنید.',
      { inline_keyboard: menu() },
      updateId,
      log,
      error
    );
    return res.json({ status: 'ok' }, 200);
  }
  if (user.usageCount >= 400) {
    await tg(
      chatId,
      `⛔ سقف مصرف ماهانه شما پر شده است. لطفاً ماه آینده دوباره تلاش کنید یا برای مشاوره حقوقی رایگان دکمه زیر را فشار دهید.`,
      { inline_keyboard: menu() },
      updateId,
      log,
      error
    );
    return res.json({ status: 'ok' }, 200);
  }
  const sess = await getActive(chatId, log, error);

  // Process voice if applicable
  if (isVoice) {
    const fileId =
      body.message.voice?.file_id ||
      body.message.audio?.file_id ||
      body.message.document?.file_id;
    text = await processVoice(
      body,
      chatId,
      updateId,
      log,
      error,
      getActive,
      saveChat,
      tg,
      menu,
      fileId
    );
    if (text === null) return res.json({ status: 'ok' }, 200);
  }

  // Process image if applicable
  if (isImage) {
    const fileId = body.message.photo[body.message.photo.length - 1].file_id;
    const description = await getImageDescription(fileId, log, error);
    if (!description) {
      await tg(
        chatId,
        '🚫 تصویر قابل پردازش نیست. لطفاً یک تصویر واضح ارسال کنید.',
        { inline_keyboard: menu() },
        updateId,
        log,
        error
      );
      return res.json({ status: 'ok' }, 200);
    }
    text = `این یک تصویر بود که کاربر ارسال کرد و محتوای آن این است: ${description}`;
    log(`Processed image as text: ${text.slice(0, 100)}...`);
    await saveChat(sess.$id, chatId, 'user', text, updateId, log, error);
  }

  // Route to handlers
  try {
    if (/^\/start/i.test(text) || text === 'back_to_menu') {
      await handleStart(chatId, updateId, log, error);
    } else if (/^\/help/i.test(text)) {
      await handleHelp(chatId, updateId, log, error);
    } else if (/^\/youtube/i.test(text)) {
      await handleYoutube(chatId, updateId, log, error);
    } else if (/^\/newchat/i.test(text)) {
      await handleNewChat(chatId, updateId, log, error);
    } else {
      // Default: AI chat
      if (!isVoice && !isImage && !isDoc) {
        await saveChat(sess.$id, chatId, 'user', text, updateId, log, error);
      }
      await processChat(
        text,
        isVoice || isImage,
        chatId,
        updateId,
        sess,
        user,
        log,
        error
      );
    }

    return res.json({ status: 'ok' }, 200);
  } catch (e) {
    error(`Handler error: ${e.message}`);
    if (chatId) {
      await tg(
        chatId,
        `🚨 خطایی رخ داد: ${e.message}\nلطفاً دوباره تلاش کنید یا از دکمه‌های زیر استفاده کنید.`,
        { inline_keyboard: menu() },
        updateId,
        log,
        error
      );
    }
    return res.json({ status: 'ok' }, 200);
  }
}
