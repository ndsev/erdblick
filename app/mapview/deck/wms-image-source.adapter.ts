import {ImageSource, WMSImageSource} from '@loaders.gl/wms';

/**
 * loaders.gl 4.4 WMS implements ImageSource structurally but extends DataSource.
 * Deck's WMS layer requires the runtime ImageSource base from this same module.
 * Keep configured request construction/decoding in loaders.gl.
 */
export class DeckWmsImageSource extends ImageSource {
    /** Bind the fully configured loaders.gl source to Deck's runtime base class. */
    constructor(private readonly source: WMSImageSource) { super(); }

    /** Preserve loaders.gl's capabilities request and metadata decoding. */
    getMetadata(): ReturnType<WMSImageSource['getMetadata']> {
        return this.source.getMetadata();
    }

    /** Delegate viewport requests without changing version, CRS or authentication. */
    getImage(parameters: Parameters<WMSImageSource['getImage']>[0]): ReturnType<WMSImageSource['getImage']> {
        return this.source.getImage(parameters);
    }
}
