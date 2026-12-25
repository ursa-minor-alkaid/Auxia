// 轻量计量：用于证明 mail_list / mail_search 不读取正文文件（bodyFileReads 不增长）。
export interface MailMetrics {
  bodyFileReads: number;
  bodyFileWrites: number;
  attachmentBytesWritten: number;
}

export const mailMetrics: MailMetrics = {
  bodyFileReads: 0,
  bodyFileWrites: 0,
  attachmentBytesWritten: 0,
};

export function resetMailMetrics(): void {
  mailMetrics.bodyFileReads = 0;
  mailMetrics.bodyFileWrites = 0;
  mailMetrics.attachmentBytesWritten = 0;
}
