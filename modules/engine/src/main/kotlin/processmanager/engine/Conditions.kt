package processmanager.engine

import processmanager.flow.*

internal fun Condition.isTrue(scope: Scope): Boolean {
    val actual = resolveReference(path, scope)
    val expected = resolveValue(value ?: jsonOf(null), scope)
    val empty = actual.isNull || (actual.isString && actual.stringValue().isEmpty()) || (actual.isContainer && actual.isEmpty)
    return when (op) {
        Operator.is_empty -> empty
        Operator.not_empty -> !empty
        Operator.eq -> actual.sameAs(expected)
        Operator.neq -> !actual.sameAs(expected)
        Operator.`in` -> expected.values().any(actual::sameAs)
        Operator.gt, Operator.gte, Operator.lt, Operator.lte -> {
            require(actual.isNumber) { "\"$path\" is not a number, so $op cannot compare it" }
            val order = actual.decimalValue().compareTo(expected.decimalValue())
            when (op) {
                Operator.gt -> order > 0
                Operator.gte -> order >= 0
                Operator.lt -> order < 0
                else -> order <= 0
            }
        }
    }
}
