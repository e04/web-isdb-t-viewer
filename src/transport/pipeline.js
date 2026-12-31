import { TransportJoiner } from './joiner.js';
import { ProgramAssociation } from './program-association.js';
import { ProgramInformation } from './program-information.js';

export class TransportPipeline {
  joiner = new TransportJoiner();
  association = new ProgramAssociation();
  information = new ProgramInformation();

  push(bytes) {
    const joined = this.joiner.push(bytes);
    if (joined.discontinuity) {
      this.information.resetFragments();
      this.association.resetFragments();
    }
    const playable = this.association.push(joined.bytes);
    const programInformation = this.information.push(
      joined.bytes,
      this.association.program?.number,
    );
    return {
      playable,
      programInformation,
      discontinuity: joined.discontinuity,
      overlap: joined.overlap,
    };
  }
}
