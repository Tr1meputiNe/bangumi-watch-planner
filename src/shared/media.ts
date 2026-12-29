export type MediaFile = {
  id: string;
  subjectId: number;
  episodeId: number;
  title: string;
  episode: number;
  ready: boolean;
  progress: number;
  taskStatus?: string;
  size: number;
  filename: string;
  webdavPath?: string;
  watched: boolean;
};

export function formatTaskProgress(file: MediaFile) {
  return `${file.taskStatus ?? '下载中'} ${Math.floor(file.progress * 100)}%`;
}

export type MediaLibrary = {
  available: boolean;
  online: boolean;
  canManage?: boolean;
  files: MediaFile[];
  webdav?: { url: string; username: string };
};
