export type MediaFile = {
  id: string;
  subjectId: number;
  episodeId: number;
  title: string;
  episode: number;
  ready: boolean;
  progress: number;
  size: number;
  filename: string;
  webdavPath?: string;
  watched: boolean;
};

export type MediaLibrary = {
  available: boolean;
  online: boolean;
  canManage?: boolean;
  files: MediaFile[];
  webdav?: { url: string; username: string };
};
