package clip.yixing.sync.service

import org.junit.Assert.*
import org.junit.Test

class CopyEventGateTest {
    @Test fun sameEventFromTwoListenersIsIgnoredButAnotherCopyIsAccepted() {
        val gate = CopyEventGate()
        assertTrue(gate.accept("text:a", 100, 1000))
        assertFalse(gate.accept("text:a", 100, 2000))
        assertTrue(gate.accept("text:a", 101, 2200))
        assertTrue(gate.accept("image:a", 102, 2300))
        assertTrue(gate.accept("text:a", 103, 2400))
    }

    @Test fun fallbackDebounceOnlyCoversConsecutiveEvents() {
        val gate = CopyEventGate()
        assertTrue(gate.accept("image:a", 0, 1000))
        assertFalse(gate.accept("image:a", 0, 1200))
        assertTrue(gate.accept("text:a", 0, 1300))
        assertTrue(gate.accept("image:a", 0, 1400))
        assertTrue(gate.accept("image:a", 0, 2200))
    }

    @Test fun internalWriteOnlySuppressesItsOwnShortEcho() {
        val gate = CopyEventGate()
        gate.internal("text:a", 1000)
        assertFalse(gate.accept("text:a", 10, 1100))
        assertTrue(gate.accept("text:b", 11, 1200))
        assertTrue(gate.accept("text:a", 12, 1900))
    }
}
