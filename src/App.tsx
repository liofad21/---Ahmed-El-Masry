import React, { useState, useRef } from 'react';
import { 
  FileText, 
  Download, 
  Settings2, 
  AlignLeft, 
  BookOpen, 
  Loader2, 
  AlertCircle,
  FileAudio,
  UploadCloud,
  FileDown,
  FileSearch,
  Code,
  RefreshCw,
  Sparkles,
  Clock,
  ShieldCheck,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Wand2,
  X
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
// @ts-ignore
import html2pdf from 'html2pdf.js';
import { saveAs } from 'file-saver';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

interface MissingItem {
  topic: string;
  missingDetail: string;
  approximateLocation: string;
  severity: 'high' | 'medium' | 'low' | string;
}

interface VerificationReport {
  coveragePercentage: number;
  isComplete: boolean;
  startCovered: boolean;
  endCovered: boolean;
  questionsCovered: boolean;
  summaryVerdict: string;
  coveredHighlights: string[];
  missingItems: MissingItem[];
}

export default function App() {
  const [inputType, setInputType] = useState<'text' | 'audio'>('audio');
  const [inputText, setInputText] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [progressMsg, setProgressMsg] = useState<string>('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pdfRef = useRef<HTMLDivElement>(null);

  const [model, setModel] = useState<'gemini-4-hydrogen' | 'gemini-3.8-flash'>('gemini-4-hydrogen');
  const [lectureMode, setLectureMode] = useState<'course' | 'general' | 'law'>('course');
  const [isLoading, setIsLoading] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  
  const [structuredLecture, setStructuredLecture] = useState<string | null>(null);
  const [verbatimTranscript, setVerbatimTranscript] = useState<string | null>(null);
  const [isCoolingDown, setIsCoolingDown] = useState(false);
  const [coolDownRemaining, setCoolDownRemaining] = useState(0);
  const [coolDownTotal, setCoolDownTotal] = useState(6);

  // Quick Completeness & Scientific Info Verification states
  const [isVerifying, setIsVerifying] = useState(false);
  const [isCompletingMissing, setIsCompletingMissing] = useState(false);
  const [verificationReport, setVerificationReport] = useState<VerificationReport | null>(null);
  const [verifiedWithModel, setVerifiedWithModel] = useState<string | null>(null);
  const [showVerificationModal, setShowVerificationModal] = useState(false);
  
  const [activeTab, setActiveTab] = useState<'structured' | 'verbatim'>('structured');
  const [isEditing, setIsEditing] = useState(false);

  const createSmartChunks = (fullText: string, targetSize = 26000): string[] => {
    if (fullText.length <= targetSize) return [fullText];
    
    const chunks: string[] = [];
    let startIndex = 0;
    
    while (startIndex < fullText.length) {
      let endIndex = startIndex + targetSize;
      if (endIndex >= fullText.length) {
        chunks.push(fullText.substring(startIndex));
        break;
      }
      
      let splitIndex = -1;
      const searchWindowStart = Math.max(startIndex, startIndex + targetSize - 2500);
      const searchWindow = fullText.substring(searchWindowStart, Math.min(endIndex + 1500, fullText.length));
      const preferredDelimiters = ["\n\n", ".\n", "!\n", "؟\n", "\n", ". ", " "];
      
      for (const delim of preferredDelimiters) {
        const found = searchWindow.lastIndexOf(delim);
        if (found !== -1) {
          splitIndex = searchWindowStart + found + delim.length;
          break;
        }
      }
      
      if (splitIndex === -1 || splitIndex <= startIndex) {
        splitIndex = endIndex;
      }
      
      chunks.push(fullText.substring(startIndex, splitIndex).trim());
      startIndex = splitIndex;
    }
    
    return chunks.filter(c => c.length > 0);
  };

  const runCoolDown = async (seconds: number, reasonMsg: string) => {
    setIsCoolingDown(true);
    setCoolDownTotal(seconds);
    for (let s = seconds; s > 0; s--) {
      setCoolDownRemaining(s);
      setProgressMsg(`${reasonMsg} (${s} ثوانٍ)...`);
      await new Promise(r => setTimeout(r, 1000));
    }
    setIsCoolingDown(false);
    setCoolDownRemaining(0);
  };

  const structureTranscript = async (text: string) => {
    try {
      setVerificationReport(null);
      setShowVerificationModal(false);

      // Process queue dynamically (~35,000 chars per chunk to save Free Tier daily quota)
      const queue = createSmartChunks(text, 35000).map((chunkText, idx, arr) => ({
        chunkText,
        label: `${idx + 1}/${arr.length}`,
        isLast: idx === arr.length - 1,
        depth: 0,
      }));

      let fullStructured = "";
      setStructuredLecture("");
      setActiveTab('structured');

      for (let i = 0; i < queue.length; i++) {
        const item = queue[i];
        const totalItems = queue.length;

        if (i > 0) {
          await runCoolDown(
            6,
            `فترة تبريد وحماية الخوادم قبل الجزء ${i + 1} من ${totalItems}`
          );
        }

        const chunkStartText = fullStructured;
        let chunkSuccess = false;
        let lastChunkError: any = null;
        let isQuotaFatal = false;

        for (let chunkAttempt = 1; chunkAttempt <= 3 && !chunkSuccess; chunkAttempt++) {
          try {
            fullStructured = chunkStartText;
            setStructuredLecture(fullStructured);

            if (chunkAttempt > 1) {
              setProgressMsg(`إصلاح تلقائي وإعادة محاولة الجزء ${i + 1} من ${totalItems} (محاولة ${chunkAttempt} من 3)...`);
              await new Promise(r => setTimeout(r, 3000));
            } else {
              setProgressMsg(`جاري تنسيق وشرح الجزء ${i + 1} من ${totalItems} بالكامل دون نقصان...`);
            }

            const chunkPayloadText = totalItems > 1
              ? `【توجيه إلزامي: هذا هو الجزء رقم (${i + 1} من إجمالي ${totalItems}) من المحاضرة. اتبع التسلسل الزمني الدقيق للمحاضرة كلمة بكلمة، وضع أي سؤال يطرحه الدكتور في مكانه الدقيق داخل العنصر أثناء الشرح (ممنوع تأجيل الأسئلة للنهاية).${item.isLast ? " وبما أن هذا هو الجزء الأخير، تأكد من استمرار الشرح وتوثيق توجيهات الدكتور الختامية حتى آخر كلمة وحتى مغادرته القاعة ووداع الطلاب." : " واشرح محتوى هذا الجزء بالكامل دون حذف أو اختصار."}】\n\n` + item.chunkText
              : item.chunkText;

            const res = await fetch("/api/structure-lecture-stream", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ text: chunkPayloadText, model, mode: lectureMode })
            });

            if (!res.ok) {
              let errorMsg = `خطأ في الاتصال بالخادم: رمز الحالة ${res.status}`;
              try {
                const errData = await res.json();
                errorMsg = errData.error || errorMsg;
              } catch (e) {}
              throw new Error(errorMsg);
            }

            const reader = res.body?.getReader();
            const decoder = new TextDecoder("utf-8");
            if (!reader) throw new Error("لم يتمكن المتصفح من قراءة دفق البيانات للمحاضرة.");

            let buffer = "";

            while (true) {
              const { done, value } = await reader.read();
              if (done) break;

              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() || "";

              for (const line of lines) {
                const cleanLine = line.trim();
                if (!cleanLine.startsWith("data: ")) continue;
                
                try {
                  const strData = cleanLine.substring(6);
                  const parsed = JSON.parse(strData);
                  if (parsed.error) {
                    if (parsed.quotaExhausted) isQuotaFatal = true;
                    throw new Error(parsed.error);
                  }
                  if (parsed.resetChunk) {
                    fullStructured = chunkStartText;
                    setStructuredLecture(fullStructured);
                  }
                  if (parsed.retryNotice) {
                    setProgressMsg(parsed.retryNotice);
                  }
                  if (parsed.text) {
                    fullStructured += parsed.text;
                    setStructuredLecture(fullStructured);
                  }
                } catch (err: any) {
                  if (err.message && !err.message.includes("Unexpected end of JSON")) {
                    throw err;
                  }
                }
              }
            }

            if (buffer.trim()) {
              const cleanLine = buffer.trim();
              if (cleanLine.startsWith("data: ")) {
                try {
                  const strData = cleanLine.substring(6);
                  const parsed = JSON.parse(strData);
                  if (parsed.error) {
                    if (parsed.quotaExhausted) isQuotaFatal = true;
                    throw new Error(parsed.error);
                  }
                  if (parsed.resetChunk) {
                    fullStructured = chunkStartText;
                    setStructuredLecture(fullStructured);
                  }
                  if (parsed.retryNotice) setProgressMsg(parsed.retryNotice);
                  if (parsed.text) {
                    fullStructured += parsed.text;
                    setStructuredLecture(fullStructured);
                  }
                } catch (e) {}
              }
            }

            fullStructured += "\n\n";
            setStructuredLecture(fullStructured);
            chunkSuccess = true;
          } catch (err: any) {
            lastChunkError = err;
            const msgStr = String(err?.message || "");
            if (isQuotaFatal || msgStr.includes("الحصة اليومية") || msgStr.includes("Settings > Secrets")) {
              isQuotaFatal = true;
              break; // Do NOT retry or spam backend when free daily quota is reached!
            }
            console.warn(`Client chunk ${i + 1} attempt ${chunkAttempt} error:`, err);
            if (chunkAttempt < 3) {
              await new Promise(r => setTimeout(r, 2000));
            }
          }
        }

        // Self-healing fallback on client: if a non-quota error occurred and chunk can be split smaller, split & splice
        if (!chunkSuccess) {
          if (!isQuotaFatal && item.depth < 2 && item.chunkText.length > 7000) {
            const subParts = createSmartChunks(item.chunkText, Math.ceil(item.chunkText.length / 2));
            if (subParts.length > 1) {
              setProgressMsg(`تقسيم تلقائي ذكي للجزء ${i + 1} لتجاوز الضغط وإكماله بالكامل...`);
              const spliced = subParts.map((sub, subIdx) => ({
                chunkText: sub,
                label: `${i + 1}.${subIdx + 1}`,
                isLast: item.isLast && subIdx === subParts.length - 1,
                depth: item.depth + 1,
              }));
              queue.splice(i + 1, 0, ...spliced);
              fullStructured = chunkStartText;
              setStructuredLecture(fullStructured);
              await runCoolDown(4, "إعادة تجهيز الأجزاء المقسمة تلقائياً");
              continue;
            }
          }

          let msg = lastChunkError?.message || "حدث خطأ غير متوقع";
          try {
            const parsed = JSON.parse(msg);
            if (parsed?.error?.message) msg = parsed.error.message;
          } catch (e) {}
          setError(isQuotaFatal ? msg : `تعذر إتمام المعالجة رغم المحاولات التلقائية: ${msg}`);
          return;
        }
      }

      setProgressMsg('');
    } catch (err: any) {
      let msg = err.message || "حدث خطأ غير متوقع أثناء الهيكلة";
      try {
        const parsed = JSON.parse(msg);
        if (parsed?.error?.message) msg = parsed.error.message;
      } catch (e) {}
      setError("خطأ أثناء الهيكلة: " + msg);
    }
  };

  const handleVerifyCompleteness = async () => {
    const sourceText = (verbatimTranscript || inputText || "").trim();
    if (!sourceText || !structuredLecture?.trim()) {
      setError("يجب وجود النص الأصلي والمذكرة المهيكلة لإجراء الفحص والمقارنة.");
      return;
    }

    setError(null);
    setIsVerifying(true);
    setShowVerificationModal(true);

    try {
      const res = await fetch("/api/verify-completeness", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceText,
          structuredText: structuredLecture,
          model,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "فشل إجراء فحص الاكتمال");
      }
      setVerificationReport(data.report);
      setVerifiedWithModel(data.modelUsed || model);
    } catch (err: any) {
      setError("تعذر إتمام الفحص: " + (err.message || "خطأ غير متوقع"));
      setShowVerificationModal(false);
    } finally {
      setIsVerifying(false);
    }
  };

  const handleCompleteMissing = async () => {
    const sourceText = (verbatimTranscript || inputText || "").trim();
    if (!sourceText || !structuredLecture?.trim() || !verificationReport) return;

    setIsCompletingMissing(true);
    setError(null);
    try {
      const res = await fetch("/api/complete-missing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceText,
          structuredText: structuredLecture,
          missingItems: verificationReport.missingItems,
          mode: lectureMode,
          model,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "تعذر استكمال النواقص");
      }
      if (data.additions?.trim()) {
        const updatedLecture = structuredLecture.trim() + "\n\n---\n\n" + data.additions.trim();
        setStructuredLecture(updatedLecture);
        // Re-verify immediately with updated notes
        const verifyRes = await fetch("/api/verify-completeness", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sourceText,
            structuredText: updatedLecture,
            model,
          }),
        });
        if (verifyRes.ok) {
          const verifyData = await verifyRes.json();
          setVerificationReport(verifyData.report);
          setVerifiedWithModel(verifyData.modelUsed || model);
        }
      }
    } catch (err: any) {
      setError("تعذر استكمال النواقص: " + (err.message || "خطأ غير متوقع"));
    } finally {
      setIsCompletingMissing(false);
    }
  };

  const handleRestructureVerbatim = async () => {
    if (!verbatimTranscript?.trim()) return;
    setError(null);
    setIsLoading(true);
    await structureTranscript(verbatimTranscript);
    setIsLoading(false);
    setProgressMsg('');
  };

  const handleProcessText = async () => {
    if (!inputText.trim()) {
      setError("الرجاء إدخال نص المحاضرة أولاً");
      return;
    }
    
    setError(null);
    setIsLoading(true);
    setVerbatimTranscript(inputText);
    
    await structureTranscript(inputText);
    setIsLoading(false);
  };

  const handleAudioUpload = async () => {
    if (!selectedFile) {
      setError("الرجاء اختيار ملف صوتي");
      return;
    }
    
    setError(null);
    setIsLoading(true);
    setVerbatimTranscript('');
    setStructuredLecture(null);
    setVerificationReport(null);
    setActiveTab('verbatim');
    
    const fileId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // Split every audio upload into at least 4 parts, and cap each part at 20MB
    // so it stays safely under proxy request size limits (~32MB) and never fails.
    const MAX_CHUNK_BYTES = 20 * 1024 * 1024;
    const CHUNKS = selectedFile.size < 4
      ? 1
      : Math.max(4, Math.ceil(selectedFile.size / MAX_CHUNK_BYTES));
    const chunkSize = Math.ceil(selectedFile.size / CHUNKS);
    
    try {
      for (let i = 0; i < CHUNKS; i++) {
        const start = i * chunkSize;
        const end = i === CHUNKS - 1 ? selectedFile.size : Math.min((i + 1) * chunkSize, selectedFile.size);
        const chunk = selectedFile.slice(start, end);

        let uploaded = false;
        let lastUploadErr: any = null;

        for (let attempt = 1; attempt <= 3 && !uploaded; attempt++) {
          try {
            setProgressMsg(
              attempt === 1
                ? `جاري رفع الملف الصوتي... (الجزء ${i + 1} من ${CHUNKS})`
                : `إعادة محاولة رفع الجزء ${i + 1} من ${CHUNKS} (محاولة ${attempt} من 3)...`
            );

            const formData = new FormData();
            formData.append("chunk", chunk, `${selectedFile.name}.part${i}`);
            formData.append("fileId", fileId);
            formData.append("chunkIndex", i.toString());
            formData.append("totalChunks", CHUNKS.toString());

            const res = await fetch("/api/upload-chunk", {
              method: "POST",
              body: formData
            });

            if (!res.ok) {
              let errText = `فشل رفع الجزء ${i + 1} (رمز ${res.status})`;
              try {
                const errJson = await res.json();
                if (errJson?.error) errText = errJson.error;
              } catch {}
              throw new Error(errText);
            }

            uploaded = true;
          } catch (uploadErr: any) {
            lastUploadErr = uploadErr;
            if (attempt < 3) {
              await new Promise((r) => setTimeout(r, 1500 * attempt));
            }
          }
        }

        if (!uploaded) {
          throw lastUploadErr || new Error(`فشل رفع الجزء ${i + 1} من ${CHUNKS} بعد 3 محاولات`);
        }
      }

      setProgressMsg("تم رفع جميع الأجزاء بنجاح! جارٍ تجهيز عملية التفريغ الصوتي...");
      
      let streamFinished = false;
      const evtSource = new EventSource(
        `/api/transcribe-audio?fileId=${encodeURIComponent(fileId)}&model=${encodeURIComponent(model)}&mimeType=${encodeURIComponent(selectedFile.type)}&fileName=${encodeURIComponent(selectedFile.name)}`
      );
      
      evtSource.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          
          if (data.error) {
            streamFinished = true;
            evtSource.close();
            setError(data.error);
            setIsLoading(false);
            setProgressMsg('');
            return;
          }

          if (data.retryNotice) {
            setProgressMsg(data.retryNotice);
          } else if (data.status === 'uploading_to_gemini') {
            setProgressMsg('جاري تحليل الصوت في الخوادم...');
          } else if (data.status === 'processing_audio') {
            setProgressMsg('معالجة الملف الصوتي...');
          } else if (data.status === 'transcribing_part' || data.status === 'transcribing') {
            setProgressMsg(`يتم تفريغ المحاضرة حرفياً (الجزء ${data.step} من ${data.totalSteps || 3})...`);
          } else if (data.status === 'chunk_done') {
            setVerbatimTranscript(prev => (prev || '') + data.text + '\n\n');
          } else if (data.status === 'clearing_cache') {
            setProgressMsg('تم التفريغ بنجاح، يتم تنظيف الملفات المؤقتة...');
          } else if (data.status === 'done') {
            streamFinished = true;
            evtSource.close();
            setProgressMsg('اكتمل التفريغ بالكامل! تبدأ الآن الهيكلة التلقائية...');
            
            structureTranscript(data.fullText).then(() => {
              setIsLoading(false);
              setProgressMsg('');
            }).catch(e => {
              setError(e.message);
              setIsLoading(false);
              setProgressMsg('');
            });
          }
        } catch (e) {
          console.error("Parse error in EventSource:", e);
        }
      };
      
      evtSource.onerror = () => {
        if (!streamFinished) {
          evtSource.close();
          setIsLoading(false);
          setProgressMsg('');
          setError("انقطع الاتصال بالخادم أثناء التفريغ. يرجى المحاولة مرة أخرى.");
        }
      };

    } catch (err: any) {
      setError(err.message);
      setIsLoading(false);
      setProgressMsg('');
    }
  };

  const handleDownloadPDF = async () => {
    if (!pdfRef.current || !structuredLecture) return;
    
    setIsExporting(true);
    const element = pdfRef.current;
    
    const docTitle = lectureMode === 'law' ? 'المحاضرة_القانونية_المنظمة' : 'شرح_الدرس_المنظم';
    const opt = {
      margin: 0,
      filename: `${docTitle}.pdf`,
      image: { type: 'jpeg' as const, quality: 1.0 },
      html2canvas: { 
        scale: 3, 
        useCORS: true, 
        letterRendering: true,
        logging: false,
        width: 800,
        windowWidth: 800,
        scrollX: 0,
        scrollY: 0,
        backgroundColor: '#ffffff'
      },
      jsPDF: { unit: 'mm' as const, format: 'a4' as const, orientation: 'portrait' as const },
      pagebreak: { mode: ['avoid-all', 'css', 'legacy'] as const }
    };

    try {
      await (html2pdf().set(opt).from(element).toPdf().get('pdf').then((pdf: any) => {
        const totalPages = pdf.internal.getNumberOfPages();
        const pageWidth = pdf.internal.pageSize.getWidth();
        const pageHeight = pdf.internal.pageSize.getHeight();
        
        for (let i = 1; i <= totalPages; i++) {
          pdf.setPage(i);
          
          // Draw Box at bottom center
          const boxWidth = 30;
          const boxHeight = 8;
          const boxX = (pageWidth / 2) - (boxWidth / 2);
          const boxY = pageHeight - 15;
          
          pdf.setDrawColor(30, 27, 75); // Dark blue color
          pdf.setLineWidth(0.5);
          pdf.rect(boxX, boxY, boxWidth, boxHeight);
          
          pdf.setFontSize(9);
          pdf.setTextColor(30, 27, 75);
          const pageText = `صفحة ${i} من ${totalPages}`;
          pdf.text(pageText, pageWidth / 2, boxY + 5.5, { align: 'center' });
        }
      }) as any).save();
    } catch (err) {
      console.error("PDF Export Error:", err);
    } finally {
      setIsExporting(false);
    }
  };

  const handleDownloadHtml = () => {
    if (!pdfRef.current) return;
    const content = pdfRef.current.innerHTML;
    const docTitle = lectureMode === 'law' ? 'المحاضرة_القانونية_المنظمة' : 'شرح_الدرس_المنظم';

    const fullHtml = `
      <!DOCTYPE html>
      <html dir="rtl" lang="ar">
      <head>
        <meta charset="UTF-8">
        <title>${lectureMode === 'law' ? 'المحاضرة القانونية المنظمة' : 'مذكرة شرح وتلخيص الدرس'}</title>
        <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@300;400;600;700;900&family=Amiri:wght@400;700&display=swap" rel="stylesheet">
        <style>
          /* Global & Layout Styles */
          body { 
            background: #f1f5f9; 
            padding: 50px 20px; 
            display: flex; 
            justify-content: center; 
            margin: 0; 
            font-family: 'Cairo', sans-serif; 
            direction: rtl;
            text-align: right;
          }
          
          .pdf-content { 
            box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.1); 
            display: block !important; 
            margin: auto;
            background: #ffffff !important;
            padding: 30mm 20mm 25mm 20mm !important;
            width: 800px !important;
            box-sizing: border-box !important;
            position: relative;
          }
          
          /* Royal Frame - Double Line */
          .pdf-content::after {
            content: "";
            position: absolute;
            top: 6mm;
            left: 6mm;
            right: 6mm;
            bottom: 8mm;
            border: 4px double #1e1b4b;
            pointer-events: none;
            z-index: 1000;
            box-sizing: border-box !important;
          }
          
          .markdown-body {
            font-family: 'Cairo', sans-serif;
            color: #1e293b;
            line-height: 2;
            word-wrap: break-word;
            overflow-wrap: break-word;
            direction: rtl;
            text-align: right;
          }
          
          .markdown-body p, .markdown-body li {
            page-break-inside: avoid;
          }
          
          .markdown-body pre {
            display: none !important;
          }
          
          /* Questions and Blockquotes */
          .markdown-body blockquote {
            border-right: 5px solid #4338ca !important;
            background: #f8fafc !important;
            padding: 1.25rem 1.75rem !important;
            margin: 2rem 0 !important;
            border-radius: 0.5rem !important;
            border-left: 0 !important;
            border-top: 1px solid #e2e8f0 !important;
            border-bottom: 1px solid #e2e8f0 !important;
            position: relative !important;
            box-shadow: 0 2px 4px -1px rgba(0, 0, 0, 0.04) !important;
          }
          
          .markdown-body blockquote.doctor-question {
            border-right-color: #ef4444 !important;
            background: #fff8f8 !important;
            border-top-color: #fee2e2 !important;
            border-bottom-color: #fee2e2 !important;
          }
          
          .markdown-body blockquote p {
            font-size: 1.15rem !important;
            color: #1e293b !important;
            margin-bottom: 0 !important;
            line-height: 1.8 !important;
          }
          
          .markdown-body blockquote strong {
            color: #4338ca !important;
            font-weight: 800 !important;
            display: inline-block !important;
            margin-bottom: 0.25rem !important;
          }
          
          .markdown-body h1 {
            font-size: 2.25rem !important;
            font-weight: 900 !important;
            color: #1e1b4b !important;
            text-align: center !important;
            margin-bottom: 2rem !important;
            letter-spacing: -0.025em !important;
            line-height: 1.2 !important;
            position: relative !important;
            padding-bottom: 1rem !important;
          }
          
          .markdown-body h1::after {
            content: "" !important;
            position: absolute !important;
            bottom: 0 !important;
            left: 25% !important;
            right: 25% !important;
            height: 4px !important;
            background: #1e1b4b !important;
            border-radius: 2px !important;
          }
          
          .markdown-body h2 {
            font-size: 1.85rem !important;
            font-weight: 800 !important;
            color: #312e81 !important;
            margin-top: 2.5rem !important;
            margin-bottom: 1.75rem !important;
            display: flex !important;
            align-items: center !important;
            gap: 0.75rem !important;
          }
          
          .markdown-body h2::before {
            content: "◈" !important;
            color: #4338ca !important;
          }
          
          .markdown-body h3 {
            font-size: 1.45rem !important;
            font-weight: 700 !important;
            color: #4338ca !important;
            margin-top: 2.5rem !important;
            margin-bottom: 1.25rem !important;
            padding-right: 1rem !important;
            border-right: 3px solid #e2e8f0 !important;
          }
          
          .markdown-body p {
            line-height: 2 !important;
            margin-bottom: 1.75rem !important;
            text-align: justify !important;
            font-size: 1.1rem !important;
            color: #334155 !important;
          }
          
          .markdown-body strong {
            color: #1e1b4b !important;
            font-weight: 900 !important;
            background-color: rgba(254, 243, 199, 0.4) !important;
            padding: 0 2px !important;
          }
          
          .markdown-body ul {
            margin-bottom: 2.5rem !important;
            padding-right: 1.5rem !important;
            list-style: none !important;
          }
          
          .markdown-body ul li {
            margin-bottom: 1rem !important;
            line-height: 1.7 !important;
            position: relative !important;
            padding-right: 1.5rem !important;
          }
          
          .markdown-body ul li::before {
            content: "✦" !important;
            position: absolute !important;
            right: 0 !important;
            color: #6366f1 !important;
            font-weight: bold !important;
          }
          
          /* Hierarchical Mind Map Styling */
          .markdown-body ul ul {
            margin-right: 2rem !important;
            margin-top: 0.5rem !important;
            border-right: 2px solid #e2e8f0 !important;
            padding-right: 1.5rem !important;
          }
          
          .markdown-body ul ul li::before {
            content: "↳" !important;
            color: #94a3b8 !important;
            right: -20px !important;
          }
          
          .markdown-body hr {
            margin: 2rem 0 !important;
            border: 0 !important;
            border-top: 2px dashed #e2e8f0 !important;
          }
          
          /* Table Styles */
          table {
            width: 100% !important;
            border-collapse: collapse !important;
            margin: 2.5rem 0 !important;
            font-size: 1rem !important;
            text-align: right !important;
            direction: rtl !important;
            border: 1px solid #cbd5e1 !important;
            box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05) !important;
          }
          
          th {
            background-color: #1e1b4b !important;
            color: #ffffff !important;
            font-weight: bold !important;
            padding: 1rem !important;
            border: 1px solid #cbd5e1 !important;
          }
          
          td {
            padding: 0.85rem 1rem !important;
            border: 1px solid #cbd5e1 !important;
            line-height: 1.7 !important;
            color: #334155 !important;
            background-color: #ffffff !important;
            vertical-align: top !important;
          }
          
          tr:nth-child(even) td {
            background-color: #f8fafc !important;
          }
          
          tr:hover td {
            background-color: #f1f5f9 !important;
          }
          
          /* Header and Footer */
          .pdf-header {
            position: relative !important;
            z-index: 10 !important;
            margin-bottom: 25px !important;
            padding-bottom: 15px !important;
            text-align: center !important;
            border-bottom: 2px solid #1e1b4b !important;
            display: flex !important;
            flex-direction: column !important;
            align-items: center !important;
            gap: 10px !important;
          }
          
          .pdf-header h1 {
            margin: 0 !important;
            padding: 0 !important;
          }
          
          .pdf-header p {
            margin: 0 !important;
            font-size: 14px !important;
            color: #64748b !important;
          }
          
          .pdf-footer {
            position: relative !important;
            z-index: 1 !important;
            margin-top: 60px !important;
            padding-top: 25px !important;
            border-top: 1px solid #e2e8f0 !important;
            font-size: 9pt !important;
            color: #64748b !important;
            text-align: center !important;
          }
        </style>
      </head>
      <body>
        <div class="pdf-content markdown-body" style="width: 800px;">
          ${content}
        </div>
      </body>
      </html>
    `;
    const blob = new Blob([fullHtml], { type: 'text/html' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${docTitle}.html`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleDownloadWord = async () => {
    if (!pdfRef.current || !structuredLecture) return;
    
    setIsExporting(true);
    const docTitle = lectureMode === 'law' ? 'المحاضرة_القانونية_المنظمة' : 'شرح_الدرس_المنظم';
    try {
      // Create a blob that Word can read as an HTML document with better spacing
      const header = `
        <html xmlns:o='urn:schemas-microsoft-com:office:office' 
              xmlns:w='urn:schemas-microsoft-com:office:word' 
              xmlns='http://www.w3.org/TR/REC-html40'>
        <head>
          <meta charset="utf-8">
          <title>${docTitle}</title>
          <!--[if gte mso 9]>
          <xml>
            <w:WordDocument>
              <w:View>Print</w:View>
              <w:Zoom>100</w:Zoom>
              <w:DoNotOptimizeForBrowser/>
            </w:WordDocument>
          </xml>
          <![endif]-->
          <style>
            @page {
              margin: 1in;
              mso-header-margin: .5in;
              mso-footer-margin: .5in;
              mso-paper-source: 0;
            }
            body { 
              font-family: 'Arial', sans-serif; 
              direction: rtl; 
              line-height: 1.5;
            }
            h1 { color: #1e1b4b; text-align: center; font-size: 24pt; margin-bottom: 20pt; }
            h2 { color: #312e81; border-bottom: 1px solid #ccc; font-size: 18pt; margin-top: 25pt; }
            h3 { color: #4338ca; font-size: 14pt; margin-top: 15pt; }
            p { margin-bottom: 10pt; text-align: justify; }
            blockquote { 
              background: #f8fafc; 
              border-right: 5px solid #1e1b4b; 
              padding: 10pt; 
              margin: 15pt 0; 
              mso-border-right-alt: 5pt solid #1e1b4b;
            }
            ul { list-style-type: disc; margin-right: 20pt; }
            li { margin-bottom: 5pt; }
            /* Word-Specific Table styles to ensure comparisons show beautifully in Microsoft Word */
            table {
              width: 100%;
              border-collapse: collapse;
              margin: 20px 0;
              font-family: 'Arial', sans-serif;
              direction: rtl;
            }
            th {
              background-color: #1e1b4b;
              color: #ffffff;
              font-weight: bold;
              padding: 10px;
              border: 1px solid #cbd5e1;
              text-align: right;
            }
            td {
              padding: 8px 10px;
              border: 1px solid #e2e8f0;
              color: #334155;
              text-align: right;
              vertical-align: top;
            }
            tr:nth-child(even) td {
              background-color: #f8fafc;
            }
          </style>
        </head>
        <body lang=AR-SA style='tab-interval:.5in'>
          <div class="Section1">
            ${pdfRef.current.innerHTML}
          </div>
        </body>
        </html>
      `;
      
      const blob = new Blob(['\ufeff', header], {
        type: 'application/msword'
      });
      
      saveAs(blob, `${docTitle}.doc`);
    } catch (err) {
      console.error("Word Export Error:", err);
      setError("فشل تصدير ملف Word.");
    } finally {
      setIsExporting(false);
    }
  };
  const handleDownloadMarkdown = () => {
    const docTitle = lectureMode === 'law' ? 'المحاضرة_المهيكلة' : 'شرح_الدرس_المنظم';
    const content = activeTab === 'structured' && structuredLecture 
      ? structuredLecture 
      : verbatimTranscript;
      
    if (!content) return;
    
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = activeTab === 'structured' ? `${docTitle}.md` : 'التفريغ_الحرفي.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const formatFileSize = (bytes: number) => {
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  };

  return (
    <div className="min-h-screen bg-[#f8fafc] text-gray-900 font-sans" dir="rtl">
      {/* Header */}
      <header className="bg-white border-b border-gray-200 sticky top-0 z-10">
        <div className="max-w-6xl mx-auto px-4 h-16 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <BookOpen className="w-6 h-6 text-indigo-600" />
            <h1 className="text-xl font-bold tracking-tight text-gray-900">
              منسق ومبسط المحاضرات والكورسات
            </h1>
          </div>
          
          <div className="flex items-center gap-3">
            {/* Mode Selector */}
            <div className="flex items-center gap-1.5 bg-gray-50 px-2.5 py-1 rounded-lg border border-gray-200">
              <span className="text-xs font-semibold text-gray-500">النمط:</span>
              <select
                value={lectureMode}
                onChange={(e) => setLectureMode(e.target.value as 'course' | 'general' | 'law')}
                className="bg-transparent border-none text-xs sm:text-sm font-medium focus:ring-0 cursor-pointer py-1 pr-1 text-gray-800"
              >
                <option value="course">شرح وتبسيط كورس ولغات (ألماني/إنجليزي)</option>
                <option value="general">مذكرة دراسية وشرح عام</option>
                <option value="law">صياغة قانونية مقالية</option>
              </select>
            </div>

            {/* Model Selector (Working Free Models Only) */}
            <div className="flex items-center gap-1.5 bg-gray-50 px-2.5 py-1 rounded-lg border border-gray-200">
              <Settings2 className="w-4 h-4 text-gray-500" />
              <select
                value={model}
                onChange={(e) => setModel(e.target.value as 'gemini-4-hydrogen' | 'gemini-3.8-flash')}
                className="bg-transparent border-none text-xs sm:text-sm font-medium focus:ring-0 cursor-pointer py-1 pr-1 text-gray-800"
              >
                <option value="gemini-4-hydrogen">Gemini 4 Hydrogen (مجاني تلقائي + تبديل ذكي)</option>
                <option value="gemini-3.8-flash">Gemini 3.8 Flash (مجاني)</option>
              </select>
            </div>
            
            <div className="flex items-center gap-2">
              {(structuredLecture || verbatimTranscript) && (
                <div className="flex items-center gap-2">
                  {activeTab === 'structured' && structuredLecture && (
                    <div className="flex items-center gap-2">
                       {(verbatimTranscript || inputText.trim()) && (
                         <button
                           onClick={handleVerifyCompleteness}
                           disabled={isVerifying || isLoading}
                           className="flex items-center gap-1.5 px-3.5 py-2 bg-amber-500 hover:bg-amber-600 disabled:bg-amber-300 text-white rounded-lg text-sm font-semibold transition-all shadow-sm cursor-pointer"
                           title="مقارنة سريعة بين النص الأصلي والمذكرة للتأكد من عدم سقوط أي معلومة علمية"
                         >
                           {isVerifying ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
                           <span>فحص الاكتمال</span>
                         </button>
                       )}
                       <button
                        onClick={() => setIsEditing(!isEditing)}
                        className={cn(
                          "flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all shadow-sm",
                          isEditing 
                            ? "bg-amber-100 text-amber-700 hover:bg-amber-200 border border-amber-200" 
                            : "bg-white text-gray-700 hover:bg-gray-50 border border-gray-200"
                        )}
                      >
                        {isEditing ? <FileText className="w-4 h-4" /> : <Settings2 className="w-4 h-4" />}
                        <span>{isEditing ? "عرض المحاضرة" : "تعديل النص"}</span>
                      </button>
                       <button
                        onClick={handleDownloadPDF}
                        disabled={isExporting}
                        className="flex items-center gap-2 px-4 py-2 bg-indigo-600 text-white hover:bg-indigo-700 rounded-lg text-sm font-medium transition-all shadow-sm disabled:bg-indigo-300"
                      >
                        {isExporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileDown className="w-4 h-4" />}
                        <span>PDF</span>
                      </button>
                      <button
                        onClick={handleDownloadWord}
                        disabled={isExporting}
                        className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white hover:bg-blue-700 rounded-lg text-sm font-medium transition-all shadow-sm disabled:bg-blue-300"
                      >
                        {isExporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSearch className="w-4 h-4" />}
                        <span>Word</span>
                      </button>
                      <button
                        onClick={handleDownloadHtml}
                        className="flex items-center gap-2 px-4 py-2 bg-emerald-600 text-white hover:bg-emerald-700 rounded-lg text-sm font-medium transition-all shadow-sm"
                      >
                        <Code className="w-4 h-4" />
                        <span>HTML</span>
                      </button>
                    </div>
                  )}
                  <button
                    onClick={handleDownloadMarkdown}
                    className="flex items-center gap-2 px-4 py-2 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 rounded-lg text-sm font-medium transition-colors border border-indigo-100"
                  >
                    <Download className="w-4 h-4" />
                    <span>ملف نصي</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-4 py-8 grid grid-cols-1 lg:grid-cols-12 gap-8">
        {/* Left Column: Input */}
        <div className="lg:col-span-5 flex flex-col gap-4">
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm flex flex-col min-h-[500px]">
            {/* Input Type Tabs */}
            <div className="flex border-b border-gray-200 bg-gray-50/50 rounded-t-xl overflow-hidden">
              <button
                onClick={() => setInputType('audio')}
                className={cn(
                  "flex-1 py-4 text-sm font-medium transition-colors border-b-2 flex items-center justify-center gap-2",
                  inputType === 'audio' 
                    ? "border-indigo-600 text-indigo-700 bg-white" 
                    : "border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50"
                )}
              >
                <FileAudio className="w-4 h-4" />
                رفع ملف صوتي
              </button>
              <button
                onClick={() => setInputType('text')}
                className={cn(
                  "flex-1 py-4 text-sm font-medium transition-colors border-b-2 flex items-center justify-center gap-2",
                  inputType === 'text' 
                    ? "border-indigo-600 text-indigo-700 bg-white" 
                    : "border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50"
                )}
              >
                <AlignLeft className="w-4 h-4" />
                نص مكتوب
              </button>
            </div>
            
            <div className="flex-1 p-4 flex flex-col">
              {inputType === 'text' ? (
                <>
                  <label className="block text-sm font-semibold text-gray-700 mb-3 flex items-center gap-2">
                    نص المحاضرة الخام
                  </label>
                  <textarea
                    value={inputText}
                    onChange={(e) => setInputText(e.target.value)}
                    placeholder="قم بلصق تفريغ المحاضرة هنا..."
                    className="flex-1 w-full p-4 bg-gray-50 border border-gray-200 rounded-lg resize-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition-all text-sm leading-relaxed"
                  />
                  
                  {error && (
                    <div className="mt-4 p-3.5 bg-red-50 border border-red-200 text-red-700 rounded-lg flex items-start gap-2 text-sm">
                      <AlertCircle className="w-5 h-5 shrink-0 text-red-600 mt-0.5" />
                      <p className="flex-1 font-medium">{error}</p>
                    </div>
                  )}

                  {isLoading && progressMsg && (
                    <div className={cn(
                      "mt-4 p-4 rounded-xl border transition-all duration-300",
                      isCoolingDown 
                        ? "bg-sky-50 border-sky-200 text-sky-950 shadow-sm"
                        : "bg-indigo-50 border-indigo-100 text-indigo-950"
                    )}>
                      <div className="flex items-center justify-between mb-1.5">
                        <div className="flex items-center gap-2.5">
                          {isCoolingDown ? (
                            <Clock className="w-5 h-5 text-sky-600 animate-pulse shrink-0" />
                          ) : (
                            <Loader2 className="w-5 h-5 text-indigo-600 animate-spin shrink-0" />
                          )}
                          <span className="text-xs sm:text-sm font-semibold">
                            {progressMsg}
                          </span>
                        </div>
                        {isCoolingDown && (
                          <span className="px-2 py-0.5 bg-sky-200/80 text-sky-900 rounded font-bold text-xs font-mono">
                            {coolDownRemaining}s
                          </span>
                        )}
                      </div>
                      {isCoolingDown && (
                        <div className="w-full bg-sky-200/60 rounded-full h-1.5 overflow-hidden mt-2">
                          <div 
                            className="bg-sky-500 h-1.5 rounded-full transition-all duration-1000 ease-linear"
                            style={{ width: `${((coolDownTotal - coolDownRemaining) / Math.max(1, coolDownTotal)) * 100}%` }}
                          />
                        </div>
                      )}
                    </div>
                  )}
                  
                  <button
                    onClick={handleProcessText}
                    disabled={isLoading || !inputText.trim()}
                    className="mt-4 w-full bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-400 text-white py-3 rounded-lg font-medium shadow-sm transition-all flex items-center justify-center gap-2"
                  >
                    {isLoading ? (
                      <>
                        <Loader2 className="w-5 h-5 animate-spin" />
                        جارِ المعالجة والهيكلة...
                      </>
                    ) : (
                      <>
                        <FileText className="w-5 h-5" />
                        هيكلة المحاضرة
                      </>
                    )}
                  </button>
                </>
              ) : (
                <>
                  <div className="flex-1 border-2 border-dashed border-gray-300 rounded-xl bg-gray-50 flex flex-col items-center justify-center p-6 text-center hover:bg-gray-100 transition-colors">
                    <UploadCloud className="w-12 h-12 text-indigo-400 mb-4" />
                    <h3 className="text-lg font-semibold text-gray-900 mb-2">رفع المحاضرة الصوتية</h3>
                    <p className="text-sm text-gray-500 mb-6 max-w-xs">
                      يتم رفع الملف مقسماً على 4 أجزاء على الأقل لضمان الثبات وعدم الفشل (حتى 200 ميجابايت)، ثم تفريغه وهيكلته.
                    </p>
                    
                    <input 
                      type="file" 
                      accept="audio/*" 
                      className="hidden" 
                      ref={fileInputRef}
                      onChange={(e) => {
                         if (e.target.files && e.target.files[0]) {
                           setSelectedFile(e.target.files[0]);
                         }
                      }}
                    />
                    
                    <button 
                      onClick={() => fileInputRef.current?.click()}
                      className="px-6 py-2 bg-white border border-gray-300 rounded-lg shadow-sm text-sm font-medium text-gray-700 hover:bg-gray-50 transition-colors"
                    >
                      تصفح الملفات
                    </button>

                    {selectedFile && (
                      <div className="mt-6 p-4 bg-white border border-indigo-100 rounded-lg flex items-center justify-between w-full shadow-sm">
                        <div className="flex items-center gap-3">
                          <FileAudio className="w-8 h-8 text-indigo-500" />
                          <div className="text-right">
                            <p className="text-sm font-medium text-gray-900 truncate max-w-[150px]" dir="ltr">
                              {selectedFile.name}
                            </p>
                            <p className="text-xs text-gray-500">
                              {formatFileSize(selectedFile.size)}
                            </p>
                          </div>
                        </div>
                        <button 
                          onClick={() => setSelectedFile(null)}
                          className="text-red-500 text-xs font-medium hover:text-red-700 px-2 py-1 flex-shrink-0"
                        >
                          إزالة
                        </button>
                      </div>
                    )}
                  </div>

                  {error && (
                    <div className="mt-4 p-3.5 bg-red-50 border border-red-200 text-red-700 rounded-lg flex flex-col gap-2.5 text-sm">
                      <div className="flex items-start gap-2">
                        <AlertCircle className="w-5 h-5 shrink-0 text-red-600 mt-0.5" />
                        <p className="flex-1 font-medium">{error}</p>
                      </div>
                      {verbatimTranscript && (
                        <div className="flex items-center justify-between pt-2 border-t border-red-200/60">
                          <span className="text-xs text-red-600">التفريغ الحرفي محفوظ بالكامل:</span>
                          <button
                            onClick={handleRestructureVerbatim}
                            disabled={isLoading}
                            className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 text-white rounded text-xs font-semibold flex items-center gap-1.5 transition-colors shadow-sm cursor-pointer"
                          >
                            <RefreshCw className={cn("w-3.5 h-3.5", isLoading && "animate-spin")} />
                            إعادة الهيكلة الآن
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {isLoading && progressMsg && (
                    <div className={cn(
                      "mt-4 p-4 rounded-xl border transition-all duration-300",
                      isCoolingDown 
                        ? "bg-sky-50 border-sky-200 text-sky-950 shadow-sm"
                        : "bg-indigo-50 border-indigo-100 text-indigo-950"
                    )}>
                      <div className="flex items-center justify-between mb-1.5">
                        <div className="flex items-center gap-2.5">
                          {isCoolingDown ? (
                            <Clock className="w-5 h-5 text-sky-600 animate-pulse shrink-0" />
                          ) : (
                            <Loader2 className="w-5 h-5 text-indigo-600 animate-spin shrink-0" />
                          )}
                          <span className="text-xs sm:text-sm font-semibold">
                            {progressMsg}
                          </span>
                        </div>
                        {isCoolingDown && (
                          <span className="px-2 py-0.5 bg-sky-200/80 text-sky-900 rounded font-bold text-xs font-mono">
                            {coolDownRemaining}s
                          </span>
                        )}
                      </div>
                      {isCoolingDown && (
                        <div className="w-full bg-sky-200/60 rounded-full h-1.5 overflow-hidden mt-2">
                          <div 
                            className="bg-sky-500 h-1.5 rounded-full transition-all duration-1000 ease-linear"
                            style={{ width: `${((coolDownTotal - coolDownRemaining) / Math.max(1, coolDownTotal)) * 100}%` }}
                          />
                        </div>
                      )}
                    </div>
                  )}

                  <button
                    onClick={handleAudioUpload}
                    disabled={isLoading || !selectedFile}
                    className="mt-4 w-full bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-400 text-white py-3 rounded-lg font-medium shadow-sm transition-all flex items-center justify-center gap-2"
                  >
                    {isLoading ? (
                      <>
                        <Loader2 className="w-5 h-5 animate-spin" />
                        جارِ التفريغ والهيكلة...
                      </>
                    ) : (
                      <>
                        <FileAudio className="w-5 h-5" />
                        بدء التفريغ والهيكلة
                      </>
                    )}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Right Column: Output */}
        <div className="lg:col-span-7">
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden min-h-[500px] flex flex-col">
            {/* Tabs */}
            <div className="flex border-b border-gray-200 bg-gray-50/50">
              <button
                onClick={() => setActiveTab('structured')}
                className={cn(
                  "flex-1 py-4 text-sm font-medium transition-colors border-b-2",
                  activeTab === 'structured' 
                    ? "border-indigo-600 text-indigo-700 bg-white" 
                    : "border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50"
                )}
              >
                المحاضرة المهيكلة
              </button>
              <button
                onClick={() => setActiveTab('verbatim')}
                className={cn(
                  "flex-1 py-4 text-sm font-medium transition-colors border-b-2",
                  activeTab === 'verbatim' 
                    ? "border-indigo-600 text-indigo-700 bg-white" 
                    : "border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50"
                )}
              >
                التفريغ الحرفي
              </button>
            </div>

            {/* Content Area */}
            <div className="flex-1 p-6 overflow-y-auto max-h-[800px] prose prose-indigo max-w-none rtl:prose-p:text-right rtl:prose-headings:text-right">
              {activeTab === 'structured' && structuredLecture && (verbatimTranscript || inputText.trim()) && !isLoading && (
                <div className="mb-5 p-3.5 bg-gradient-to-l from-amber-50 to-indigo-50/70 border border-amber-200/80 rounded-xl flex flex-wrap items-center justify-between gap-3 not-prose shadow-sm">
                  <div className="flex items-center gap-2.5">
                    <ShieldCheck className="w-5 h-5 text-amber-600 shrink-0" />
                    <div>
                      <p className="text-xs sm:text-sm font-bold text-gray-900">
                        تأكد بنظرة سريعة من عدم سقوط أي معلومة علمية
                      </p>
                      <p className="text-xs text-gray-600">
                        قارن النص الأصلي بالمذكرة للتحقق من وجود كل العناصر والأسئلة حتى وداع الدكتور.
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={handleVerifyCompleteness}
                    disabled={isVerifying}
                    className="px-4 py-2 bg-amber-600 hover:bg-amber-700 disabled:bg-amber-400 text-white rounded-lg text-xs sm:text-sm font-semibold flex items-center gap-2 shadow-sm transition-colors cursor-pointer"
                  >
                    {isVerifying ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
                    <span>{isVerifying ? 'جارٍ المقارنة والفحص...' : 'مقارنة النص بالمذكرة الآن'}</span>
                  </button>
                </div>
              )}
              {activeTab === 'structured' && (
                structuredLecture ? (
                  <div className="markdown-body text-gray-800 leading-loose h-full">
                    {isEditing ? (
                      <textarea
                        value={structuredLecture}
                        onChange={(e) => setStructuredLecture(e.target.value)}
                        className="w-full h-[600px] p-4 bg-gray-50 border border-indigo-200 rounded-lg font-mono text-sm leading-relaxed focus:ring-2 focus:ring-indigo-500 outline-none"
                        dir="rtl"
                      />
                    ) : (
                      <ReactMarkdown
                        remarkPlugins={[remarkGfm]}
                        components={{
                          blockquote: ({node, ...props}) => {
                            const stringified = JSON.stringify(props.children, (key, value) => 
                              key === '_owner' || key === 'ref' ? undefined : value
                            );
                            const isDoctor = stringified.includes('❓') || stringified.includes('🔥') || stringified.includes('سؤال');
                            return (
                              <blockquote 
                                {...props} 
                                className={isDoctor ? "doctor-question" : ""}
                              />
                            );
                          }
                        }}
                      >
                        {structuredLecture}
                      </ReactMarkdown>
                    )}
                    
                    {/* Hidden Container for PDF Export - Rendered off-screen so tables can have real measurements and appear in HTML/PDF exports */}
                    <div style={{ position: 'absolute', left: '-9999px', top: '-9999px', overflow: 'hidden', height: '0px', width: '0px' }}>
                      <div ref={pdfRef} className="pdf-content markdown-body" dir="rtl" style={{ width: '800px' }}>
                        <div className="pdf-header">
                          <h1>{lectureMode === 'law' ? 'المحاضرة القانونية المنظمة' : 'مذكرة شرح وتلخيص الدرس'}</h1>
                          <p>{lectureMode === 'course' ? 'شرح تعليمي وافٍ ومبسط • عناصر مستقلة وأسئلة الدكتور الحرفية' : 'تفريغ وتنسيق احترافي • نظام المذاكرة الذكي'}</p>
                        </div>
                        <ReactMarkdown
                          remarkPlugins={[remarkGfm]}
                          components={{
                            blockquote: ({node, ...props}) => {
                              const stringified = JSON.stringify(props.children, (key, value) => 
                                key === '_owner' || key === 'ref' ? undefined : value
                              );
                              const isDoctor = stringified.includes('❓') || stringified.includes('🔥') || stringified.includes('سؤال');
                              return (
                                <blockquote 
                                  {...props} 
                                  className={isDoctor ? "doctor-question" : ""}
                                />
                              );
                            }
                          }}
                        >
                          {structuredLecture}
                        </ReactMarkdown>
                        <div className="pdf-footer">
                          <p style={{ marginBottom: '5px' }}>صدرت هذه الوثيقة آلياً كـ ورقة مذاكرة معتمدة</p>
                          <p style={{ fontWeight: 700 }}>{new Date().toLocaleDateString('ar-EG', { year: 'numeric', month: 'long', day: 'numeric' })}</p>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="h-full flex flex-col items-center justify-center text-gray-400 space-y-4 py-20">
                    <BookOpen className="w-12 h-12 opacity-20" />
                    <p>قم بإدخال النص ومعالجته لرؤية المحاضرة المهيكلة</p>
                  </div>
                )
              )}
              
              {activeTab === 'verbatim' && (
                verbatimTranscript ? (
                  <div className="flex flex-col gap-4">
                    {/* Action Bar for Verbatim */}
                    <div className="flex items-center justify-between p-3 bg-indigo-50/80 border border-indigo-100 rounded-lg">
                      <div className="flex items-center gap-2 text-xs sm:text-sm text-indigo-900 font-medium">
                        <Sparkles className="w-4 h-4 text-indigo-600 shrink-0" />
                        <span>تم تفريغ المحاضرة بنجاح ({verbatimTranscript.length} حرف)</span>
                      </div>
                      <button
                        onClick={handleRestructureVerbatim}
                        disabled={isLoading}
                        className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-400 text-white text-xs font-semibold rounded-lg shadow-sm transition-all flex items-center gap-1.5 cursor-pointer"
                      >
                        <RefreshCw className={cn("w-3.5 h-3.5", isLoading && "animate-spin")} />
                        {isLoading ? 'جارِ الهيكلة...' : 'هيكلة وتنسيق هذا التفريغ'}
                      </button>
                    </div>

                    <div className="whitespace-pre-wrap text-gray-800 text-base leading-loose font-serif p-2">
                      {verbatimTranscript}
                    </div>
                  </div>
                ) : (
                  <div className="h-full flex flex-col items-center justify-center text-gray-400 space-y-4 py-20">
                    <AlignLeft className="w-12 h-12 opacity-20" />
                    <p>التفريغ الحرفي سيظهر هنا دون أي تعديل</p>
                  </div>
                )
              )}
            </div>
          </div>
        </div>
      </main>

      {/* Quick Completeness & Scientific Verification Modal */}
      {showVerificationModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4" dir="rtl">
          <div className="bg-white rounded-2xl border border-gray-200 shadow-2xl max-w-2xl w-full max-h-[88vh] flex flex-col overflow-hidden">
            {/* Modal Header */}
            <div className="px-6 py-4 border-b border-gray-100 flex items-center justify-between bg-slate-50">
              <div className="flex items-center gap-2.5">
                <ShieldCheck className="w-6 h-6 text-indigo-600" />
                <div>
                  <h2 className="text-lg font-bold text-gray-900">فحص الاكتمال والمقارنة العلمية السريعة</h2>
                  <p className="text-xs text-gray-500">مقارنة النص الأصلي بالمذكرة من أول كلمة حتى مغادرة الدكتور</p>
                </div>
              </div>
              <button
                onClick={() => setShowVerificationModal(false)}
                className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-200/70 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-6 overflow-y-auto space-y-5">
              {isVerifying ? (
                <div className="py-12 flex flex-col items-center justify-center text-center space-y-3">
                  <Loader2 className="w-10 h-10 text-indigo-600 animate-spin" />
                  <p className="text-sm font-semibold text-gray-800">
                    جارٍ مقارنة النص الخام بالمذكرة المهيكلة والتحقق من كافة المعلومات العلمية...
                  </p>
                  <p className="text-xs text-gray-500">يتم فحص البداية والعناصر والأسئلة وحتى وداع الدكتور</p>
                </div>
              ) : verificationReport ? (
                <>
                  {/* Coverage Score Banner */}
                  <div className={cn(
                    "p-4 rounded-xl border flex flex-col gap-3",
                    verificationReport.isComplete && verificationReport.missingItems.length === 0
                      ? "bg-emerald-50 border-emerald-200"
                      : "bg-amber-50 border-amber-200"
                  )}>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2.5">
                        {verificationReport.isComplete && verificationReport.missingItems.length === 0 ? (
                          <CheckCircle2 className="w-7 h-7 text-emerald-600 shrink-0" />
                        ) : (
                          <AlertTriangle className="w-7 h-7 text-amber-600 shrink-0" />
                        )}
                        <div>
                          <div className="text-base font-bold text-gray-900">
                            نسبة التغطية العلمية: {verificationReport.coveragePercentage}%
                          </div>
                          {verifiedWithModel && (
                            <div className="text-[11px] text-gray-500">تم الفحص عبر: {verifiedWithModel}</div>
                          )}
                        </div>
                      </div>
                      <span className={cn(
                        "px-3 py-1 rounded-full text-xs font-bold",
                        verificationReport.isComplete && verificationReport.missingItems.length === 0
                          ? "bg-emerald-600 text-white"
                          : "bg-amber-600 text-white"
                      )}>
                        {verificationReport.isComplete && verificationReport.missingItems.length === 0
                          ? "مكتملة بالكامل ✓"
                          : `يوجد ${verificationReport.missingItems.length} ملاحظات`}
                      </span>
                    </div>

                    <div className="w-full bg-white/80 rounded-full h-2.5 overflow-hidden border border-gray-200/60">
                      <div
                        className={cn(
                          "h-2.5 rounded-full transition-all duration-500",
                          verificationReport.coveragePercentage >= 95 ? "bg-emerald-500" : "bg-amber-500"
                        )}
                        style={{ width: `${Math.min(100, Math.max(0, verificationReport.coveragePercentage))}%` }}
                      />
                    </div>

                    <p className="text-sm text-gray-800 leading-relaxed font-medium">
                      {verificationReport.summaryVerdict}
                    </p>
                  </div>

                  {/* 4 Quick Glance Checks */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                    {[
                      { label: "بداية المحاضرة", ok: verificationReport.startCovered },
                      { label: "المعلومات العلمية", ok: verificationReport.missingItems.length === 0 },
                      { label: "أسئلة الدكتور", ok: verificationReport.questionsCovered },
                      { label: "الختام والمغادرة", ok: verificationReport.endCovered },
                    ].map((chk, idx) => (
                      <div
                        key={idx}
                        className={cn(
                          "p-3 rounded-xl border flex flex-col items-center text-center gap-1.5",
                          chk.ok ? "bg-emerald-50/70 border-emerald-200 text-emerald-900" : "bg-red-50 border-red-200 text-red-900"
                        )}
                      >
                        {chk.ok ? (
                          <CheckCircle2 className="w-5 h-5 text-emerald-600" />
                        ) : (
                          <XCircle className="w-5 h-5 text-red-600" />
                        )}
                        <span className="text-xs font-bold">{chk.label}</span>
                      </div>
                    ))}
                  </div>

                  {/* Covered Highlights */}
                  {verificationReport.coveredHighlights?.length > 0 && (
                    <div className="space-y-2">
                      <h3 className="text-sm font-bold text-gray-900 flex items-center gap-1.5">
                        <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                        أهم العناصر والمعلومات المؤكد وجودها:
                      </h3>
                      <ul className="space-y-1.5 bg-gray-50 p-3.5 rounded-xl border border-gray-200/80">
                        {verificationReport.coveredHighlights.map((item, idx) => (
                          <li key={idx} className="text-xs sm:text-sm text-gray-700 flex items-start gap-2">
                            <span className="text-emerald-600 font-bold">✓</span>
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Missing Items if any */}
                  {verificationReport.missingItems?.length > 0 ? (
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between">
                        <h3 className="text-sm font-bold text-red-700 flex items-center gap-1.5">
                          <AlertTriangle className="w-4 h-4 text-red-600" />
                          معلومات علمية أو أجزاء ناقصة مرصودة ({verificationReport.missingItems.length}):
                        </h3>
                      </div>
                      <div className="space-y-2.5">
                        {verificationReport.missingItems.map((m, idx) => (
                          <div key={idx} className="p-3.5 rounded-xl bg-red-50/70 border border-red-200 space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs sm:text-sm font-bold text-red-950">{m.topic}</span>
                              <span className="text-[11px] px-2 py-0.5 rounded bg-red-100 text-red-800 font-semibold">
                                {m.approximateLocation}
                              </span>
                            </div>
                            <p className="text-xs sm:text-sm text-red-900 leading-relaxed">{m.missingDetail}</p>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="p-4 bg-emerald-50/60 border border-emerald-200 rounded-xl text-center text-sm font-semibold text-emerald-800">
                      ممتاز! لم يتم رصد أي معلومة علمية مفقودة؛ المذكرة تغطي النص الأصلي بالكامل من بدايته حتى وداع الدكتور.
                    </div>
                  )}
                </>
              ) : null}
            </div>

            {/* Modal Footer */}
            {!isVerifying && verificationReport && (
              <div className="px-6 py-4 border-t border-gray-100 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
                <button
                  onClick={handleVerifyCompleteness}
                  disabled={isCompletingMissing}
                  className="px-4 py-2 bg-white hover:bg-gray-100 border border-gray-300 text-gray-700 rounded-lg text-xs sm:text-sm font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw className="w-4 h-4" />
                  <span>إعادة الفحص</span>
                </button>

                <div className="flex items-center gap-2">
                  {(verificationReport.missingItems.length > 0 || !verificationReport.endCovered) && (
                    <button
                      onClick={handleCompleteMissing}
                      disabled={isCompletingMissing}
                      className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-400 text-white rounded-lg text-xs sm:text-sm font-semibold flex items-center gap-2 shadow-sm cursor-pointer"
                    >
                      {isCompletingMissing ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Wand2 className="w-4 h-4" />
                      )}
                      <span>{isCompletingMissing ? 'جارٍ إضافة النواقص...' : 'استكمال وإضافة النواقص تلقائياً'}</span>
                    </button>
                  )}
                  <button
                    onClick={() => setShowVerificationModal(false)}
                    className="px-4 py-2 bg-gray-900 hover:bg-gray-800 text-white rounded-lg text-xs sm:text-sm font-semibold cursor-pointer"
                  >
                    إغلاق
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
