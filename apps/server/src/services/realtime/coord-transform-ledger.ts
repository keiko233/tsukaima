import {
	type CoordLedgerEpoch,
	type DisplayRotation,
	clampUnitInterval,
	rotateNormalizedPoint,
	unrotateNormalizedPoint,
} from "@tsukaima/contracts";

export interface Point2D {
	readonly x: number;
	readonly y: number;
}

export interface FourSpacePoint {
	readonly device: Point2D;
	readonly logical: Point2D;
	readonly normalized: Point2D;
	readonly video: Point2D;
}

export function rotateNormalized(xNorm: number, yNorm: number, rotation: DisplayRotation): Point2D {
	return rotateNormalizedPoint(xNorm, yNorm, rotation);
}

export function unrotateNormalized(xRot: number, yRot: number, rotation: DisplayRotation): Point2D {
	return unrotateNormalizedPoint(xRot, yRot, rotation);
}

/**
 * Deterministic 4-space coordinate transform ledger:
 * normalized [0,1]^2 <-> video (contentRect) <-> logical <-> physical device pixels.
 */
export class CoordTransformLedger {
	private epoch: CoordLedgerEpoch;

	constructor(initialEpoch: CoordLedgerEpoch) {
		this.epoch = initialEpoch;
	}

	getEpoch(): CoordLedgerEpoch {
		return this.epoch;
	}

	updateEpoch(nextEpoch: CoordLedgerEpoch): void {
		this.epoch = nextEpoch;
	}

	normalizedToAllSpaces(xNorm: number, yNorm: number): FourSpacePoint {
		const nx = clampUnitInterval(xNorm);
		const ny = clampUnitInterval(yNorm);
		const [rx, ry, rw, rh] = this.epoch.contentRect;
		const video: Point2D = {
			x: Math.round(rx + nx * (rw - 1)),
			y: Math.round(ry + ny * (rh - 1)),
		};

		const rot = rotateNormalizedPoint(nx, ny, this.epoch.rotation);
		const logical: Point2D = {
			x: Math.round(rot.x * (this.epoch.logicalWidth - 1)),
			y: Math.round(rot.y * (this.epoch.logicalHeight - 1)),
		};

		const devW =
			this.epoch.deviceWidth ?? Math.round(this.epoch.logicalWidth * this.epoch.scaleFactor);
		const devH =
			this.epoch.deviceHeight ?? Math.round(this.epoch.logicalHeight * this.epoch.scaleFactor);
		const device: Point2D = {
			x: Math.round(rot.x * (devW - 1)),
			y: Math.round(rot.y * (devH - 1)),
		};

		return {
			device,
			logical,
			normalized: { x: nx, y: ny },
			video,
		};
	}

	videoToNormalized(videoX: number, videoY: number): Point2D {
		const [rx, ry, rw, rh] = this.epoch.contentRect;
		const x = rw > 1 ? clampUnitInterval((videoX - rx) / (rw - 1)) : 0;
		const y = rh > 1 ? clampUnitInterval((videoY - ry) / (rh - 1)) : 0;
		return { x, y };
	}

	logicalToNormalized(logicalX: number, logicalY: number): Point2D {
		const xRot =
			this.epoch.logicalWidth > 1 ? clampUnitInterval(logicalX / (this.epoch.logicalWidth - 1)) : 0;
		const yRot =
			this.epoch.logicalHeight > 1
				? clampUnitInterval(logicalY / (this.epoch.logicalHeight - 1))
				: 0;
		return unrotateNormalizedPoint(xRot, yRot, this.epoch.rotation);
	}

	deviceToNormalized(deviceX: number, deviceY: number): Point2D {
		const devW =
			this.epoch.deviceWidth ?? Math.round(this.epoch.logicalWidth * this.epoch.scaleFactor);
		const devH =
			this.epoch.deviceHeight ?? Math.round(this.epoch.logicalHeight * this.epoch.scaleFactor);
		const xRot = devW > 1 ? clampUnitInterval(deviceX / (devW - 1)) : 0;
		const yRot = devH > 1 ? clampUnitInterval(deviceY / (devH - 1)) : 0;
		return unrotateNormalizedPoint(xRot, yRot, this.epoch.rotation);
	}
}
