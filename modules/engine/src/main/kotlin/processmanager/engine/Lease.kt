package processmanager.engine

import java.time.Duration
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

class TookTooLong(limit: Duration) : RuntimeException("It took longer than $limit")

/** Keeps the lease on a run while the engine works on it, and stops the work when the lease is lost. */
internal class Lease(private val store: RunStore, private val claim: Claim) : AutoCloseable {
    private val lost = CompletableFuture<Nothing>()
    private val renewer = Thread.ofVirtual().name("lease-${claim.runId}").start(::keep)

    private fun keep() {
        var renewedAt = System.nanoTime()
        try {
            while (true) {
                Thread.sleep(store.lease.dividedBy(4))
                val startedAt = System.nanoTime()
                try {
                    store.renew(claim)
                    renewedAt = startedAt
                } catch (error: RuntimeException) {
                    // A short database fault is harmless as long as the lease itself has not ended.
                    val age = Duration.ofNanos(System.nanoTime() - renewedAt)
                    if (error is LeaseLost || age > store.lease.multipliedBy(4).dividedBy(5)) {
                        lost.completeExceptionally(LeaseLost())
                        return
                    }
                }
            }
        } catch (_: InterruptedException) {
            // The run is done.
        }
    }

    val isLost: Boolean get() = lost.isDone

    fun check() {
        if (isLost) throw LeaseLost()
    }

    /** Runs a call to the outside world. Stops waiting for it when it takes too long or the lease is lost. */
    fun <T> call(limit: Duration, work: () -> T): T {
        check()
        val result = CompletableFuture<T>()
        val thread = Thread.ofVirtual().start {
            try {
                result.complete(work())
            } catch (error: Throwable) {
                result.completeExceptionally(error)
            }
        }
        try {
            CompletableFuture.anyOf(result, lost).get(limit.toMillis(), TimeUnit.MILLISECONDS)
            return result.get()
        } catch (error: ExecutionException) {
            check()
            throw error.cause!!
        } catch (_: TimeoutException) {
            throw TookTooLong(limit)
        } finally {
            thread.interrupt()
        }
    }

    override fun close() = renewer.interrupt()
}

/** Passes on what must stop the engine itself, so that only faults of the outside world are handled. */
internal fun Exception.unlessStopped(): Exception {
    if (this is LeaseLost || this is InterruptedException) throw this
    return this
}

internal val Exception.text: String get() = message ?: toString()
