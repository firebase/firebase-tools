import * as pathLib from "path";

import { RemoveRemote } from "../removeRemote";

export class FakeRemoveRemote implements RemoveRemote {
  data: any;
  largeThreshold: number;

  /**
   * @constructor
   * @param data           the fake database structure. Each leaf is an integer representing the subtree's size.
   * @param largeThreshold the threshold to determine if a delete exceeds the writeSizeLimit.
   *                       If the sum of all leaves to delete is larger than largeThreshold,
   *                       the delete will return false.
   */
  constructor(data: any, largeThreshold = 10) {
    this.data = data;
    this.largeThreshold = largeThreshold;
  }

  deletePath(path: string): Promise<boolean> {
    const d = this._dataAtpath(path);
    const size = this._size(d);
    if (size > this.largeThreshold) {
      return Promise.resolve(false);
    }
    this._deletePath(path);
    return Promise.resolve(true);
  }

  async deleteSubPath(path: string, subPaths: string[]): Promise<boolean> {
    const d = this._dataAtpath(path);
    let size = 0;
    for (const p of subPaths) {
      size += this._size(d[p]);
    }
    if (size > this.largeThreshold) {
      return false;
    }
    for (const p of subPaths) {
      await this.deletePath(`${path}/${p}`);
    }
    return true;
  }

  private _deletePath(path: string): void {
    if (path === "/") {
      this.data = null;
      return;
    }
    const parentDir = pathLib.dirname(path);
    const basename = pathLib.basename(path);
    delete this._dataAtpath(parentDir)[basename];
    if (Object.keys(this._dataAtpath(parentDir)).length === 0) {
      return this._deletePath(parentDir);
    }
  }

  private _size(data: any): number {
    if (typeof data === "number") {
      return data;
    }
    let size = 0;
    for (const key of Object.keys(data)) {
      size += this._size(data[key]);
    }
    return size;
  }

  private _dataAtpath(path: string): any {
    const splitedPath = path.slice(1).split("/");
    let d = this.data;
    for (const p of splitedPath) {
      if (d && p !== "") {
        if (typeof d === "number") {
          d = null;
        } else {
          d = d[p];
        }
      }
    }
    return d;
  }
}
