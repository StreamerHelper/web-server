import {
  BilibiliSubmissionEntity,
  SubmissionPart,
  SubmissionStatus,
} from '../entity/bilibili-submission.entity';

export interface SubmissionPlan {
  submission: BilibiliSubmissionEntity;
  addedPartsCount: number;
  shouldEnqueue: boolean;
}

export class SubmissionRequestError extends Error {
  constructor(message: string, readonly status = 409) {
    super(message);
  }
}

export function hasUploadReceipt(part: SubmissionPart): boolean {
  return Boolean(part.filename?.trim() && Number(part.cid) > 0);
}

// 全 P 上传后可能只是丢了提交回执。追加分片同样会触发首次提交，必须先核对。
export function requireUnsubmittedVod(sub: BilibiliSubmissionEntity): void {
  if (
    sub.status === SubmissionStatus.FAILED &&
    !sub.bvid &&
    ((sub.parts?.length && sub.parts.every(hasUploadReceipt)) ||
      sub.parts?.some(part => part.remoteSynced) ||
      Number(sub.avid) > 0)
  ) {
    throw new SubmissionRequestError(
      '稿件可能已提交，请先到 B 站创作中心核对，避免重复投稿'
    );
  }
}
