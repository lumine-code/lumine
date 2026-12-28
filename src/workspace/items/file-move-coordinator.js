"use strict";

// Documents must see confirmed paths before repository discovery resumes.
// Always finish both scopes, even when retargeting a document fails.
async function completeMoves(transactions, confirmedRenames) {
  const failures = [];
  for (const transaction of transactions) {
    try {
      await transaction.complete(confirmedRenames);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, "Unable to complete file move");
}

module.exports = class FileMoveCoordinator {
  #readiness = Promise.resolve();
  #pending = new Set();

  begin(plannedRenames, { documents, repositories, cancelPathOpens }) {
    // Document hooks can synchronously initiate another move. Reserve our
    // place and expose pending work to session snapshots before calling them.
    const previous = this.#readiness;
    const turn = Promise.withResolvers();
    this.#readiness = turn.promise;
    const settlement = Promise.withResolvers();
    this.#pending.add(settlement.promise);
    const settle = () => {
      this.#pending.delete(settlement.promise);
      settlement.resolve();
    };

    const transactions = [];
    let ready;
    let completion;
    const complete = (confirmedRenames = []) => {
      if (!completion) {
        // Publish the result before a completion callback can call us again.
        completion = Promise.withResolvers();
        completion.resolve(completeMoves(transactions, confirmedRenames).finally(settle));
      }
      return completion.promise;
    };

    try {
      const documentMove = documents.beginFileMove(plannedRenames);
      transactions.push(documentMove);
      const repositoryMove = repositories.beginFileMove(plannedRenames);
      transactions.push(repositoryMove);
      ready = Promise.all([previous, documentMove.ready, repositoryMove.ready]).then(() => {});
      cancelPathOpens(documentMove);
      return { ready, complete };
    } catch (error) {
      if (transactions.length) void complete().catch((releaseError) => console.error(releaseError));
      else settle();
      throw error;
    } finally {
      // Reject a failed preparation promptly, but keep later workers behind
      // any earlier preparation. Copying itself does not hold up the queue.
      turn.resolve(
        ready?.catch(() => {
          void complete().catch(() => {});
          return previous;
        }) ?? previous,
      );
    }
  }

  resetReadiness() {
    // A replacement workspace can start work independently. Its session still
    // needs to wait for owners from the previous layout to finish cleanup.
    this.#readiness = Promise.resolve();
  }

  hasPending() {
    return this.#pending.size > 0;
  }

  async whenSettled() {
    while (this.hasPending()) await Promise.all(this.#pending);
  }
};
